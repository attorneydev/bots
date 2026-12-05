import path from 'node:path';

export const MCP_EMPTY = { mcpServers: {} };

const RESEARCH = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'Bash(bots:*)'];

export function policyFor(bot, cfg) {
  return {
    permissions: {
      defaultMode: 'dontAsk',
      allow: bot.preset === 'ops' ? [...RESEARCH, 'Bash'] : [...RESEARCH],
      deny: ['Read(/' + cfg.secrets + '/**)', 'Read(/' + cfg.serverDir + '/**)'],
    },
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: bot.preset === 'ops' ? cfg.guard : cfg.guard + ' --research' }] }] },
    autoMemoryDirectory: path.join(cfg.data, bot.name, 'memory'),
    claudeMdExcludes: [cfg.operatorClaudeMd, '**/CLAUDE.md'],
  };
}

export function systemPromptFor(bot, common) {
  return common.replaceAll('<name>', bot.name) + '\n\n' + bot.instructions;
}
