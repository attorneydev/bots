import path from 'node:path';

export const MCP_EMPTY = { mcpServers: {} };

const RESEARCH = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'Bash(bots:*)'];

export function policyFor(bot, cfg) {
  return {
    permissions: {
      defaultMode: 'dontAsk',
      // draft (builder): chat only, no tools
      allow: bot.preset === 'draft' ? [] : bot.preset === 'ops' ? [...RESEARCH, 'Bash'] : [...RESEARCH],
      // Monitor runs shell commands and skips the Bash-only guard hook; Edit rules also cover Write.
      deny: ['Read(/' + cfg.secrets + '/**)', 'Read(/' + cfg.serverDir + '/**)', 'Monitor',
        // research: no dot-files in the home (the CLI's shell snapshot would source them)
        ...(bot.preset === 'ops' ? [] : ['Edit(~/.*)'])],
    },
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: bot.preset === 'ops' ? cfg.guard : cfg.guard + ' --research' }] }] },
    autoMemoryDirectory: path.join(cfg.data, bot.name, 'memory'),
    claudeMdExcludes: [cfg.operatorClaudeMd, '**/CLAUDE.md'],
  };
}

export function systemPromptFor(bot, common) {
  return common.replaceAll('<name>', bot.name) + '\n\n' + bot.instructions;
}
