// AI Sprite Studio — AI Agent Handoff card
//
// Copies the MCP server config for the chosen client (from server.mjs, or a
// template on a static host) and the active animation row or frame task.
import { writeClipboard } from './clipboard.js';

const MCP_JSON_TEMPLATE = {
  mcpServers: {
    'aisprite-studio': {
      command: 'node',
      args: ['/absolute/path/to/aisprite-studio/mcp-server/dist/index.js'],
      env: { AISPRITE_STUDIO_ROOT: '/absolute/path/to/aisprite-studio' },
    },
  },
};
const CODEX_TOML_TEMPLATE = '[mcp_servers.aisprite-studio]\ncommand = "node"\nargs = ["/absolute/path/to/aisprite-studio/mcp-server/dist/index.js"]';
const MANUAL_HANDOFF = 'Use “Copy active row task” (whole animation in 4K) or “Copy active frame task”, download the 4K Guide PNG below, give the prompt and references to your image AI, then drop the resulting PNG into Browser Pipeline (JS) — or submit through a local MCP-capable agent.';

/**
 * Wire the card's buttons and show whether the local MCP bridge is ready.
 * @param {{
 *   staticMode: boolean,
 *   flashLabel: (button: HTMLElement, label: string, ok?: boolean) => void,
 *   activeFrameTask: () => Promise<object | string>,
 *   activeRowTask?: () => Promise<object | string>,
 * }} options  `activeFrameTask` / `activeRowTask` return the task, or a short reason when unavailable.
 */
export async function configureAgentHandoff({ staticMode, flashLabel, activeFrameTask, activeRowTask }) {
  const status = document.getElementById('agent-status');
  const configButton = document.getElementById('btn-copy-agent-config');
  const rowTaskButton = document.getElementById('btn-copy-agent-row-task');
  const taskButton = document.getElementById('btn-copy-agent-task');
  const clientSelect = document.getElementById('agent-client');
  if (!status || !configButton || !taskButton) return;

  configButton.onclick = async () => {
    const selected = clientSelect?.value || 'json';
    const value = selected === 'codex'
      ? (configButton.dataset.codex || CODEX_TOML_TEMPLATE)
      : selected === 'manual'
        ? MANUAL_HANDOFF
        : (configButton.dataset.config || JSON.stringify(MCP_JSON_TEMPLATE, null, 2));
    const ok = await writeClipboard(value);
    flashLabel(configButton, ok ? (selected === 'manual' ? '✓ handoff copied' : '✓ MCP config copied') : '✗ Copy failed', ok);
  };
  if (rowTaskButton && activeRowTask) {
    rowTaskButton.onclick = async () => {
      const task = await activeRowTask();
      if (typeof task === 'string') return flashLabel(rowTaskButton, `✗ ${task}`, false);
      const ok = await writeClipboard(JSON.stringify(task, null, 2));
      flashLabel(rowTaskButton, ok ? '✓ row task copied' : '✗ Copy failed', ok);
    };
  }
  taskButton.onclick = async () => {
    const task = await activeFrameTask();
    if (typeof task === 'string') return flashLabel(taskButton, `✗ ${task}`, false);
    const ok = await writeClipboard(JSON.stringify(task, null, 2));
    flashLabel(taskButton, ok ? '✓ task copied' : '✗ Copy failed', ok);
  };

  if (staticMode) {
    status.textContent = 'No local disk server connected — use Browser Pipeline (JS) below to cut, QA & export in-browser, or clone aisprite-studio for local MCP automation.';
    configButton.textContent = 'Copy local setup template';
    return;
  }
  try {
    const response = await fetch('/api/agent-config');
    const payload = await response.json();
    configButton.dataset.config = JSON.stringify(payload.config ?? {}, null, 2);
    configButton.dataset.codex = payload.codexToml || '';
    // server.mjs answers 403 off localhost (e.g. ?mode=local on a LAN address).
    status.textContent = payload.ok ? 'Local MCP bridge is built and ready.'
      : response.ok ? `MCP needs build: ${payload.buildCommand}`
        : `MCP config unavailable: ${payload.error ?? `HTTP ${response.status}`}`;
  } catch {
    status.textContent = 'MCP config unavailable. Start the editor with npm run serve.';
  }
}
