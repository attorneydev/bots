// usage: node sock-server.mjs <sock-path> <bot-group>
// Identity = the only path the bot's uid can reach (dir operator:<group> 0710, socket operator:<group> 0660); Node has no SO_PEERCRED.
// Run as the server user (operator); the bot cannot chmod/chown a socket it doesn't own.
import net from 'node:net'; import fs from 'node:fs'; import { execFileSync } from 'node:child_process';
const [p, group] = process.argv.slice(2);
fs.rmSync(p, { force: true });
process.umask(0o177); // socket is born 0600: no permissive window before chgrp/chmod
net.createServer(c => {
  c.on('data', d => { c.end(`hello ${d.toString().trim()} from server pid ${process.pid}\n`); });
}).listen(p, () => {
  execFileSync('sudo', ['chgrp', group, p]); // operator is not in the bot group, so chgrp needs sudo
  fs.chmodSync(p, 0o660);
  console.log('ready');
});
