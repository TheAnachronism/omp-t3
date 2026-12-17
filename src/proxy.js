'use strict';

const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { frameHas, requestIdOf, stripProviderPrefix, ompAgentDir } = require('./frames.js');
const { SettlementTracker } = require('./settlement.js');
const { HoldOpenTracker } = require('./notices.js');
const { ModelCatalogManager } = require('./model_catalog.js');
const { SubagentBridge } = require('./subagent.js');
const { CommandBridge } = require('./commands.js');
const { resolveOmpPath } = require('./cli.js');
const { setupSessionSymlink } = require('./symlink.js');
const { ContractDoctor } = require('./doctor.js');
const { createToolTranslator } = require('./tool_results.js');
const pkg = require('../package.json');

function isAsyncResult(message) {
  return message?.role === 'custom' && message.customType === 'async-result';
}

// OMP consumes these wake instructions itself. Hide only the downstream
// copies, including those carried by cycle boundaries and history replies.
function visibleMessageLine(line) {
  if (!line.includes('"async-result"')) return line;
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return line;
  }

  let container;
  switch (frame.type) {
    case 'message_start':
    case 'message_update':
    case 'message_end':
      return isAsyncResult(frame.message) ? null : line;
    case 'agent_end':
      container = frame;
      break;
    case 'response':
      if (frame.command !== 'get_messages' && frame.command !== 'get_messages_page') return line;
      container = frame.data;
      break;
    default:
      return line;
  }

  const messages = container?.messages;
  if (!Array.isArray(messages) || !messages.some(isAsyncResult)) return line;
  container.messages = messages.filter((message) => !isAsyncResult(message));
  return JSON.stringify(frame);
}


/**
 * Creates the bidirectional stdio proxy pipeline.
 */
function createProxyPipeline(options) {

  const {
    clientIn,
    clientOut,
    childIn,
    childOut,
    settlementTracker = new SettlementTracker(),
    doctor = new ContractDoctor({ shimVersion: pkg.version }),
    modelManager = new ModelCatalogManager((err) => doctor.reportDiscoveryFailure(err)),
    subagentBridge = new SubagentBridge(),
    commandBridge = new CommandBridge(),
    ompPath = 'omp'
  } = options;

  let rlClient = null;
  let rlChild = null;
  let subagentSubscriptionSent = false;
  const tools = createToolTranslator();
  doctor.onSynth = (line) => clientOut.write(line);
  doctor.onNotice = (line) => clientOut.write(line);
  // Hold-open notices: the tracker writes notify frames to the consumer
  // while the run is kept open for pending async work; the subagent bridge
  // supplies the only count the bridge can state honestly.
  const holdOpen = new HoldOpenTracker((line) => clientOut.write(line));
  settlementTracker.pendingSubagents = () => subagentBridge.pendingCount();
  settlementTracker.onHoldOpen = (info) => {
    holdOpen.tick(info);
    // Settlement is withheld for pending work: also reconcile the live
    // child list so the hold-open count and card details stay truthful.
    requestSubagentRefresh();
  };
  // Interrupt translation: terminalize tracked subagents for T3 and
  // hard-cancel omp-side children BEFORE the settle synthesis runs - after
  // agent_settled T3's Pi adapter drops every frame, so this is the only
  // window in which the cards can reach their terminal state.
  settlementTracker.onAbort = () => {
    const sweep = subagentBridge.abortSweep();
    for (const line of sweep.toClient) clientOut.write(line);
    for (const line of sweep.toOmp) childIn.write(line);
  };
  // Post-abort cancellation window: children that surface AFTER the sweep
  // are cancelled the moment the bridge observes them (direct omp write).
  // A write after omp's stdin ended emits a stream error: observe it once
  // so a late window-cancel can never kill the shim.
  if (typeof childIn.on === 'function') {
    childIn.on('error', (err) => {
      console.error(`[omp-t3] omp stdin write failed (window cancel or late frame): ${err.message}`);
    });
  }
  subagentBridge.onOmpLine = (line) => childIn.write(line);
  // Reconciliation against omp's authoritative live child list
  // (get_subagents): heals missed events and refreshes card details.
  const requestSubagentRefresh = () => {
    const line = subagentBridge.refreshRequest();
    if (line) childIn.write(line);
  };
  function start() {
    rlClient = readline.createInterface({
      input: clientIn,
      crlfDelay: Infinity,
      terminal: false
    });

    // T3 Code closing its side of the pipe ends the session: end omp's stdin
    // once so omp exits on its own and child 'close' in spawnAndProxy finishes
    // the shutdown. Without this the shim and omp, including any bash jobs it
    // runs, outlive their T3 Code session. Later close events (stop() after
    // the child exited) must be no-ops.
    let clientEofHandled = false;
    rlClient.on('close', () => {
      if (clientEofHandled) return;
      clientEofHandled = true;
      if (typeof childIn.end === 'function') childIn.end();
    });

    rlChild = readline.createInterface({
      input: childOut,
      crlfDelay: Infinity,
      terminal: false
    });

    // Upstream stream: Client (T3 Code) -> Translator -> OMP
    rlClient.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      // 1. Notify settlement tracker of incoming turn commands; a manual
      //    compact request also synthesizes a downstream compaction_start
      //    (omp's manual compact emits no compaction events of its own).
      const upstreamResult = settlementTracker.handleUpstreamFrame(trimmed);
      if (upstreamResult && upstreamResult.emit) {
        clientOut.write(upstreamResult.emit);
      }
      // A plain prompt starts a fresh turn: disarm the post-abort
      // cancellation window (children spawned for THIS prompt are
      // legitimate work). abort_and_prompt needs no disarm here — its
      // window is provenance-scoped (only pre-abort calls' children are
      // cancelled), so it can stay armed across the new turn without
      // touching the new turn's spawns. Runs after handleUpstreamFrame so
      // the sweep arms before any disarm.
      if (
        /"type":\s*"prompt"/.test(trimmed)
        && !/"type":\s*"abort_and_prompt"/.test(trimmed)
      ) {
        subagentBridge.disarmAbort();
      }

      // 2. Intercept get_available_models
      const modelResult = modelManager.handleUpstreamFrame(trimmed, ompPath);
      if (modelResult.intercepted && modelResult.response) {
        clientOut.write(modelResult.response);
        return; // Intercepted: Do not forward to OMP
      }

      // 3. Serve get_commands from OMP's live catalog (translated to the Pi
      //    dialect) instead of an empty list — this populates T3's `/` and `$`
      //    menus with OMP's builtins and skills.
      if (frameHas(trimmed, 'type', 'get_commands')) {
        // Echo the id with its original JSON type — T3 correlates by value.
        const id = requestIdOf(trimmed);
        const reqId = id !== undefined && id !== null ? id : '1';
        commandBridge.answerGetCommands(
          reqId,
          (refreshLine) => childIn.write(refreshLine),
          (answer) => clientOut.write(answer)
        );
        return;
      }

      // 4. Normalize set_model if redundant provider prefix is present (e.g. from existing thread state)
      if (frameHas(trimmed, 'type', 'set_model')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && parsed.type === 'set_model' && parsed.provider && typeof parsed.modelId === 'string') {
            const cleanId = stripProviderPrefix(parsed.modelId, parsed.provider);
            if (cleanId !== parsed.modelId) {
              parsed.modelId = cleanId;
              childIn.write(JSON.stringify(parsed) + '\n');
              return;
            }
          }
        } catch {
          // Fall through to default passthrough
        }
      }

      // 5. Byte-preserving transparent passthrough
      childIn.write(line + '\n');
    });

    // Downstream stream: OMP -> Translator -> Client (T3 Code)
    rlChild.on('line', (rawLine) => {
      const line = visibleMessageLine(rawLine);
      if (line === null) return;
      const trimmed = line.trim();
      // 0. On the child's ready frame, opt into subagent frame forwarding so
      //    the bridge can enrich T3's subagent cards with live status/text.
      if (!subagentSubscriptionSent && trimmed.includes('"type":"ready"')) {
        subagentSubscriptionSent = true;
        childIn.write(JSON.stringify({ type: 'set_subagent_subscription', level: 'events' }) + '\n');
      }

      // 0.2 The subscription confirmation means omp's subagent event bus is
      //     now live: reconcile once against the authoritative snapshot so
      //     children spawned before the subscription are not invisible.
      if (frameHas(trimmed, 'command', 'set_subagent_subscription')) {
        requestSubagentRefresh();
      }

      // 0.5 Contract doctor: arms the settle watchdog on OMP's settlement
      //     announcement, clears it on session_settled.
      doctor.observeDownstream(trimmed);

      // 1. Check settlement tracker (session_settled -> agent_settled, prompt_result)
      const settleResult = settlementTracker.handleDownstreamFrame(trimmed);
      if (settleResult.handled) {
        if (!settleResult.suppress && settleResult.emit) {
          clientOut.write(settleResult.emit);
          if (settleResult.emit.includes('"agent_settled"')) {
            doctor.noteSettled();
            tools.clear();
            // The run finalized: the next hold interval starts fresh.
            holdOpen.clear();
          }
        }
        return;
      }

      // 2. Check command bridge (catalog pushes, injected refresh responses,
      //    local command_output -> rendered turn output)
      const cmdResult = commandBridge.handleDownstreamFrame(trimmed);
      if (cmdResult.handled) {
        if (cmdResult.emit) {
          clientOut.write(cmdResult.emit);
        }
        return;
      }

      // 3. Check subagent bridge (subagent_* events, task tool-card
      //    status lines, and responses to bridge-injected ompt3-sub-* RPC)
      if (trimmed.includes('ompt3-sub-')) {
        try {
          const bridgeResp = subagentBridge.handleBridgeResponse(JSON.parse(trimmed));
          if (bridgeResp.handled) {
            if (bridgeResp.emit) clientOut.write(bridgeResp.emit);
            return;
          }
        } catch {
          // Malformed: fall through to the normal subagent path.
        }
      }
      const subResult = subagentBridge.handleDownstreamFrame(trimmed);
      if (subResult.handled) {
        if (subResult.line) clientOut.write(subResult.line);
        // A new task tool call opened, or an ambiguous child update was
        // withheld: reconcile against omp's authoritative snapshot —
        // it carries explicit parents and can attribute the withheld child.
        if (subResult.taskStarted || subResult.refreshRequested) requestSubagentRefresh();
        return;
      }

      // 4. Translate detached evals and image previews; preserve other lines.
      const translated = tools.translate(line);
      if (translated !== null) clientOut.write(translated + '\n');
    });
  }

  function stop() {
    // Cancel a pending command-catalog refresh first: its timer must not
    // fire into closed interfaces.
    commandBridge.dispose();
    if (rlClient) rlClient.close();
    if (rlChild) rlChild.close();
    doctor.stop();
  }


  return {
    start,
    stop,
    settlementTracker,
    modelManager,
    subagentBridge,
    commandBridge
  };
}

/**
 * Spawns OMP child process and starts proxying standard I/O.
 * @param {string[]} ompArgs Arguments to pass to omp
 * @param {{ t3ExtensionPath?: string }} [options] When the launched T3
 *   extension is the shim-managed adapted copy, its path replaces the
 *   incoming T3_PI_MCP_EXTENSION_PATH so the extension's own tool-ownership
 *   identity check keeps matching the file omp actually loaded.
 */
function spawnAndProxy(ompArgs, options = {}) {
  const ompPath = resolveOmpPath();

  // Ensure ~/.pi/agent/sessions -> ~/.omp/agent/sessions symlink exists for T3 usage scraper
  setupSessionSymlink(true);

  const doctor = new ContractDoctor({ shimVersion: pkg.version });
  const modelManager = new ModelCatalogManager((err) => doctor.reportDiscoveryFailure(err));
  // Pre-warm model catalog cache so get_available_models is instantaneous.
  // MUST be async: a synchronous execSync here stalls every frame until the
  // omp models --json subprocess finishes (~0.6s+ with the real binary).
  modelManager.prewarm(ompPath);

  const childEnv = {
    ...process.env,
    PI_CODING_AGENT_DIR: ompAgentDir()
  };
  if (options.t3ExtensionPath) {
    childEnv.T3_PI_MCP_EXTENSION_PATH = options.t3ExtensionPath;
  }
  const child = spawn(ompPath, ompArgs, {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: childEnv
  });

  const pipeline = createProxyPipeline({
    clientIn: process.stdin,
    clientOut: process.stdout,
    childIn: child.stdin,
    childOut: child.stdout,
    modelManager,
    doctor,
    ompPath
  });
  doctor.init(ompPath);

  pipeline.start();

  // Propagate termination signals to child process
  const forwardSignal = (sig) => {
    if (child && !child.killed) {
      try {
        child.kill(sig);
      } catch {
        // Child might have already exited
      }
    }
  };

  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));
  process.on('SIGHUP', () => forwardSignal('SIGHUP'));

  // Clean shutdown when child process exits
  child.on('close', (code, signal) => {
    pipeline.stop();
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 0);
    }
  });

  child.on('error', (err) => {
    console.error(`[omp-t3] Failed to spawn omp child process (${ompPath}):`, err);
    process.exit(1);
  });
}

module.exports = {
  createProxyPipeline,
  spawnAndProxy
};
