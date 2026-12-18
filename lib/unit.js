import path from 'node:path';
import { providerInstance, selectionForRun } from './providers.js';
import { executableAdapter } from './providers/index.js';

export const IP_PROPS = [
  'IPAddressDeny=127.0.0.0/8',
  'IPAddressDeny=::/0',
  'IPAddressDeny=link-local',
  'IPAddressDeny=multicast',
  'IPAddressDeny=10.0.0.0/8',
  'IPAddressDeny=172.16.0.0/12',
  'IPAddressDeny=192.168.0.0/16',
  'IPAddressDeny=100.64.0.0/10',
  'IPAddressAllow=127.0.0.53/32',
];

const SYSTEM_ROOTS = ['/', '/usr', '/etc', '/opt', '/bin', '/sbin', '/lib', '/lib64', '/proc', '/sys', '/dev', '/run', '/home', '/root'];

// The tree hidden from bot runs: first path segment of the data dir (default /srv).
export function hiddenRoot(cfg) {
  const root = '/' + path.resolve(cfg.data).split('/')[1];
  const o = path.resolve(cfg.opt);
  if (SYSTEM_ROOTS.includes(root) || o === root || o.startsWith(root + '/')) throw new Error(`BOTS_DATA must not live under ${root}`);
  for (const p of [cfg.home, cfg.secrets, cfg.operatorClaudeMd]) {
    const r = path.resolve(p);
    if (r !== root && !r.startsWith(root + '/')) throw new Error(`BOTS_HOME, BOTS_SECRETS and the operator CLAUDE.md must live under ${root}`);
  }
  return root;
}

export function unitName(name, date, rand4hex) {
  const stamp = date.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return `bots-${name}-${stamp}-${rand4hex}`;
}

// Isolation props shared by bot runs and night jobs (no stdio, credential or timeout props).
export function sandboxProps({ bot, cfg }) {
  const data = `${cfg.data}/${bot.name}`;
  return [
    'UMask=0077', 'NoNewPrivileges=yes', 'PrivateTmp=yes', 'ProtectSystem=strict', 'ProtectHome=yes',
    `TemporaryFileSystem=${hiddenRoot(cfg)}:ro`, `BindPaths=${data}`, `BindReadOnlyPaths=${cfg.ctlDir}/${bot.name}`, `BindReadOnlyPaths=-${cfg.data}/_tools`, `ReadWritePaths=${data}`,
    'ProtectProc=invisible',
    ...IP_PROPS,
  ];
}

// systemd-run for one bot run. Isolation below is shared by every provider; the selected
// adapter owns its credential props, environment and CLI arguments.
export function runArgv({ bot, run, cfg, project = null, catalog = null, adapter = null }) {
  const selection = selectionForRun(bot, run);
  const a = adapter ?? executableAdapter(selection, catalog);
  if (!a) throw new Error('provider is not supported by the runner');
  const launch = a.launch({ bot, run, cfg, project, selection, provider: providerInstance(catalog, selection.providerId) });
  const n = bot.name;
  const sre = bot.preset === 'sre';
  const data = `${cfg.data}/${n}`;
  const props = [
    `WorkingDirectory=${launch.isolated ? '/' : data}`,
    `RuntimeMaxSec=${bot.timeoutMin * 60}`,
    `StandardInput=file:${run.files.prompt}`,
    `StandardOutput=file:${run.files.stream}`,
    `StandardError=file:${run.files.err}`,
    ...launch.props,
    ...(launch.isolated ? [
      'DynamicUser=yes', 'UMask=0077', 'NoNewPrivileges=yes', 'PrivateTmp=yes', 'ProtectSystem=strict',
      'ProtectHome=yes', 'ProtectProc=invisible', `TemporaryFileSystem=${hiddenRoot(cfg)}:ro`,
    ] : sre ? [ // the operator's bot: guardrails instead of a sandbox (see README)
      `InaccessiblePaths=${cfg.secrets}`, `ReadOnlyPaths=${cfg.home}`, `ReadOnlyPaths=${cfg.ctlDir}`, `ReadOnlyPaths=${cfg.serverDir}`,
      `ReadOnlyPaths=-${cfg.serverHome}/.claude`, `InaccessiblePaths=-${cfg.serverDir}/chatgpt-plan`,
      ...(bot.maintainer ? [] : [`ReadOnlyPaths=${cfg.opt}`, `ReadOnlyPaths=${cfg.appDir}`]), // the bot may restart the platform, not change it (a maintainer ships it)
    ] : [...sandboxProps({ bot, cfg }),
      // the project's sanitized code copy (lib/projects.js), read-only, through the group that owns it
      ...(project?.mirrored ? [`BindReadOnlyPaths=${cfg.data}/_mirror/${project.id}:${data}/project`, `SupplementaryGroups=botsp-${project.id}`] : [])]),
  ];
  return [
    'systemd-run', '--unit', run.unit, '--collect', '--quiet', '--expand-environment=no', '--slice=agents.slice',
    ...(launch.isolated ? [] : sre ? [`--uid=${cfg.serverUser}`] : [`--uid=bot-${n}`, `--gid=bot-${n}`]),
    ...props.flatMap(p => ['-p', p]),
    ...launch.env.flatMap(e => ['--setenv', e]),
    '--', ...launch.argv,
  ];
}
