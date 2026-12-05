#!/usr/bin/env node
// Command-line entry for `npx agent-hub-ui` / `agent-hub`: parses flags, then starts the server.
import fs from 'node:fs';

// The environment as the user started agent-hub, before flags are copied into it (--install-service checks it).
const startEnv = { ...process.env };
const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const HELP = `Agent Hub ${pkg.version}
${pkg.description}

Usage: agent-hub [options]

Options:
  -p, --port <port>          Port to listen on (default 4317, or $PORT)
      --host <host>          Address to bind (default 127.0.0.1, or $HOST).
                             Transcripts contain your code and prompts, so keep it local.
                             Any other address needs --viewer-password.
      --no-open              Don't open the browser
      --allow-send           Let the dashboard send messages and images to running sessions
                             (Claude Code, Codex, opencode, OpenClaw) on this PC and, with
                             --hub, on machines that accept them. Only the opened tab can
                             send; more tabs need the one-use link printed in the terminal
  -v, --version              Print the version
  -h, --help                 Show this help

Report this machine's agents to a hub (off unless --report-to is given):
      --report-to <url>      The hub's ingest URL, e.g. https://agent-hub.example.com:4318
      --report-key-file <f>  File holding this machine's key (or set $AGENT_HUB_REPORT_KEY)
      --share <level>        What leaves this machine (default metadata):
                               metadata  status, project folder name, model, tokens,
                                         cost, tool names and timings
                               activity  + session titles, branches, plans, subagent
                                         tasks, PR links and one-line tool summaries
                               full      + prompts, replies, tool input and output,
                                         full paths
      --allow-http           Allow a plain http:// hub that isn't on this machine
                             (only on a network that is already encrypted, like a VPN)
      --accept-messages      Let the hub's dashboard send messages and images to sessions on
                             this machine. Off by default: whoever controls the hub can then
                             instruct your agents. Needs an https:// hub; the hub also needs
                             --allow-send and "messages": true in this machine's keys entry
      --headless             Report without serving this machine's own dashboard

Run a hub that shows agents from many machines:
      --hub                  Accept reports from the machines in the keys file
      --hub-keys <file>      Keys file: { "machines": [{ "name", "sha256", "share"?, "messages"? }] }
                             Re-read on change; remove an entry to revoke a machine.
                             (or put the same JSON in $AGENT_HUB_MACHINES, e.g. in a container)
      --new-key <name>       Print a new machine key and its keys-file entry, then exit
      --ingest-port <port>   Port reporters send to (default 4318)
      --ingest-host <host>   Address for the ingest port (default 0.0.0.0)
      --tls-cert <file>      Serve the ingest port over HTTPS with this certificate…
      --tls-key <file>       …and key (PEM)
      --allowed-host <host>  Also accept this Host header, as the browser sends it (name,
                             or name:port), e.g. your reverse proxy's public name
                             (repeatable). Such viewers don't get the Projects page.
      --viewer-password <p>  Ask for this password before showing the dashboard
                             (or set $AGENT_HUB_VIEWER_PASSWORD)
      --viewer-password-file <f>
                             The same, read from a file ($AGENT_HUB_VIEWER_PASSWORD_FILE)
      --dashboard-tls        Serve the dashboard over HTTPS too, with --tls-cert/--tls-key
      --send-origin <url>    With --allow-send: also send from remote browsers that open the
                             dashboard at this https:// address (repeatable, or
                             $AGENT_HUB_SEND_ORIGINS), only to machines that accept messages.
                             Needed for a hub on a NAS or in a container
      --send-password-file <f>
                             File holding the password such a browser unlocks sending with
                             (or set $AGENT_HUB_SEND_PASSWORD; at least 12 characters)
      --data-dir <dir>       Keep the hub's machines, sessions and History here across
                             restarts ($AGENT_HUB_DATA_DIR; the container uses /data)
      --retain-days <n>      Keep ended sessions and silent machines this long (default 7)

Push notifications (when an agent needs you or finishes; also without a hub):
      --notify <target>      ntfy:https://ntfy.sh/<topic>, gotify:<url>?token=…, discord:<webhook>,
                             slack:<webhook>, telegram:<bot token>/<chat id> or webhook:<url>
                             (repeatable, or $AGENT_HUB_NOTIFY)
      --notify-file <file>   Targets from a file, one per line (keeps tokens out of a service)
      --notify-share <level> What a notification says: metadata (default), activity or full
      --notify-on <events>   waiting,done (default); add machine for hub disconnects,
                             quiet for a session working with nothing new for 15 minutes
      --notify-min-seconds <n>  Only say "finished" after a turn this long (default 30)
      --web-push             Let browsers (also a phone with the dashboard on its home screen)
                             turn on these notifications with the Notifications button; needs
                             https or this PC. Keep --data-dir so they survive a restart

      --metrics              Serve Prometheus metrics (counts only) at /metrics

Run it in the background (per user; starts at login, restarts after a failure):
      --install-service      Install and start a service that runs agent-hub with the other
                             options on this command line, plus --no-open. Windows: scheduled
                             task "Agent Hub"; macOS: LaunchAgent ui.agent-hub; Linux: systemd
                             user unit agent-hub.service. Secrets must come from files
                             (--report-key-file, --viewer-password-file)
      --uninstall-service    Stop and remove it
      --service-status       Show whether it's installed and running
      --print-service        Show what --install-service would write and run, then exit

Reads Claude Code's state from ~/.claude (or $CLAUDE_CONFIG_DIR). Never writes to it.`;

const args = process.argv.slice(2);
const allowed = [];
const notify = [];
const origins = [];
let open = true;
const SERVICE_ACTIONS = ['--install-service', '--uninstall-service', '--service-status', '--print-service'];
const service = [...new Set(args.filter((a) => SERVICE_ACTIONS.includes(a)))];
if (service.length > 1) { console.error(`Use only one of ${service.join(', ')}`); process.exit(1); }
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  const flag = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
  const value = () => {
    const v = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[++i];
    if (!v) { console.error(`Missing value for ${flag}`); process.exit(1); }
    return v;
  };
  const port = (name) => {
    const p = Number(value());
    if (!Number.isInteger(p) || p < 1 || p > 65535) { console.error(`${name} must be a number between 1 and 65535`); process.exit(1); }
    return String(p);
  };
  switch (flag) {
    case '-h': case '--help': console.log(HELP); process.exit(0); break;
    case '-v': case '--version': console.log(pkg.version); process.exit(0); break;
    case '--no-open': open = false; break;
    case '--open': open = true; break;
    case '-p': case '--port': process.env.PORT = port('--port'); break;
    case '--host': process.env.HOST = value(); break;
    case '--allow-send': process.env.AGENT_HUB_ALLOW_SEND = '1'; break;
    case '--report-to': process.env.AGENT_HUB_REPORT_TO = value(); break;
    case '--report-key-file': process.env.AGENT_HUB_REPORT_KEY_FILE = value(); break;
    case '--share': process.env.AGENT_HUB_SHARE = value(); break;
    case '--send-origin': origins.push(value()); break;
    case '--send-password-file': process.env.AGENT_HUB_SEND_PASSWORD_FILE = value(); break;
    case '--dashboard-tls': process.env.AGENT_HUB_DASHBOARD_TLS = '1'; break;
    case '--accept-messages': process.env.AGENT_HUB_ACCEPT_MESSAGES = '1'; break;
    case '--allow-http': process.env.AGENT_HUB_ALLOW_HTTP = '1'; break;
    case '--headless': process.env.AGENT_HUB_HEADLESS = '1'; break;
    case '--hub': process.env.AGENT_HUB_HUB = '1'; break;
    case '--hub-keys': process.env.AGENT_HUB_KEYS = value(); break;
    case '--ingest-port': process.env.AGENT_HUB_INGEST_PORT = port('--ingest-port'); break;
    case '--ingest-host': process.env.AGENT_HUB_INGEST_HOST = value(); break;
    case '--tls-cert': process.env.AGENT_HUB_TLS_CERT = value(); break;
    case '--tls-key': process.env.AGENT_HUB_TLS_KEY = value(); break;
    case '--allowed-host': allowed.push(value()); break;
    case '--install-service': case '--uninstall-service': case '--service-status': case '--print-service': break;
    case '--viewer-password-file': process.env.AGENT_HUB_VIEWER_PASSWORD_FILE = value(); break;
    case '--data-dir': process.env.AGENT_HUB_DATA_DIR = value(); break;
    case '--retain-days': process.env.AGENT_HUB_RETAIN_DAYS = value(); break;
    case '--notify': notify.push(value()); break;
    case '--notify-file': process.env.AGENT_HUB_NOTIFY_FILE = value(); break;
    case '--notify-share': process.env.AGENT_HUB_NOTIFY_SHARE = value(); break;
    case '--notify-on': process.env.AGENT_HUB_NOTIFY_ON = value(); break;
    case '--notify-min-seconds': process.env.AGENT_HUB_NOTIFY_MIN_SECONDS = value(); break;
    case '--web-push': process.env.AGENT_HUB_WEB_PUSH = '1'; break;
    case '--metrics': process.env.AGENT_HUB_METRICS = '1'; break;
    case '--viewer-password':
      process.env.AGENT_HUB_VIEWER_PASSWORD = value();
      if (!service.length) console.warn('Note: other users of this machine can see --viewer-password in the process list. $AGENT_HUB_VIEWER_PASSWORD keeps it out.');
      break;
    case '--new-key': {
      const { newMachineKey } = await import('../server/hub.js');
      const name = value();
      try {
        const { key, entry } = newMachineKey(name);
        console.log(`Key for "${name}". Give it to that machine only; the hub keeps just the hash.

  On ${name}:   AGENT_HUB_REPORT_KEY=${key}
               (or save it to a file and pass --report-key-file <file>)

  In the hub's keys file, add to "machines":
    ${JSON.stringify(entry)}`);
        process.exit(0);
      } catch (e) { console.error(e.message); process.exit(1); }
      break;
    }
    default: console.error(`Unknown option: ${a}\n\n${HELP}`); process.exit(1);
  }
}

if (service.length) {
  const { runService } = await import('./service.js');
  process.exitCode = runService(service[0], { args, env: startEnv });
} else {
  if (allowed.length) process.env.AGENT_HUB_ALLOWED_HOSTS = [process.env.AGENT_HUB_ALLOWED_HOSTS, ...allowed].filter(Boolean).join(',');
  if (origins.length) process.env.AGENT_HUB_SEND_ORIGINS = [process.env.AGENT_HUB_SEND_ORIGINS, ...origins].filter(Boolean).join(',');
  if (notify.length) process.env.AGENT_HUB_NOTIFY = [process.env.AGENT_HUB_NOTIFY, ...notify].filter(Boolean).join(' ');
  if (open && process.env.AGENT_HUB_HEADLESS !== '1') process.env.AGENT_HUB_OPEN = '1';
  await import('../server/index.js');
}
