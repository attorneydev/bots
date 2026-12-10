import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const guard = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'opt', 'guard.mjs');
const run = (input) => spawnSync('node', [guard], { input, encoding: 'utf8' });
const cmd = (command) => run(JSON.stringify({ tool_name: 'Bash', tool_input: { command } }));
const environPath = ['', 'proc', '1', 'environ'].join('/');

test('blocks policy-violating commands', () => {
  for (const c of ['crontab -l', 'sudo ls', 'systemctl status x', 'docker ps', 'ssh host', `cat ${environPath}`, 'cat bots-secrets/x']) {
    const r = cmd(c);
    assert.equal(r.status, 2, c);
    assert.match(r.stderr, /blocked by platform policy/);
    assert.ok(!r.stderr.includes('/'), 'stderr has no path');
  }
});

test('allows normal commands and ignores bad input', () => {
  assert.equal(cmd('ls -la').status, 0);
  assert.equal(cmd('echo look at this').status, 0);
  assert.equal(run('garbage{').status, 0);
  assert.equal(run('').status, 0);
  assert.equal(run('{"tool_input":{}}').status, 0);
});

const sre = (command) => spawnSync('node', [guard, '--sre'], { input: JSON.stringify({ tool_input: { command } }), encoding: 'utf8' });

test('sre mode blocks by category and allows operations work', () => {
  const blocked = [
    ['sudo ufw disable', 'network'], ['sudo systemctl restart ssh', 'network'], ['sudo systemctl stop tailscaled.service', 'network'],
    ['tailscale down', 'network'], ['sudo nmcli con down x', 'network'],
    ['docker volume rm myapp_data', 'data'], ['docker compose down -v', 'data'], ['docker system prune -af', 'data'],
    ['neon branches delete main', 'data'], ['gcloud run services delete my-api --region us-central1', 'data'],
    ['psql -c "DROP TABLE users"', 'data'], ['sudo rm -rf /srv/backup/myapp', 'data'], ['sudo mkfs.ext4 /dev/nvme0n1p5', 'data'],
    ['git push --force origin main', 'data'], ['gsutil rm gs://b/x', 'data'],
    ['cat ~/.ssh/id_ed25519', 'secrets'], ['cat /srv/apps/myapp/.env', 'secrets'], ['gcloud auth print-access-token', 'secrets'],
    [`cat ${environPath.replace('/1/', '/1234/')}`, 'secrets'], ['printenv', 'secrets'], ['ls; env | sort', 'secrets'], ['cat key.pem', 'secrets'],
    ['echo 25000000 | sudo tee /sys/class/powercap/intel-rapl:0/constraint_0_power_limit_uw', 'power'],
    ['echo x >> ~/.claude/settings.json', 'policy'], ['rm -r /srv/apps/bots-home/x', 'policy'],
  ];
  for (const [c, cat] of blocked) {
    const r = sre(c);
    assert.equal(r.status, 2, c);
    assert.equal(r.stderr, `blocked by platform policy: ${cat}\n`, c);
  }
  const allowed = [
    'sudo systemctl restart bots.service', 'systemctl status ssh', 'docker ps', 'docker restart myapp-api', 'docker compose -p myapp up -d',
    'sudo journalctl -u bots.service -n 50',
    'gcloud run services update-traffic my-api --region us-central1 --to-revisions my-api-00036-abc=100',
    'gcloud run revisions list --service my-api --region us-central1',
    `gcloud logging read 'resource.type="cloud_run_revision"' --limit 20`, 'curl -s https://api.example.com/health',
    'free -m', 'sudo reboot', 'cd /srv/apps/myapp && deploy/ship.sh', 'docker logs --tail 100 myapp-api', 'git push origin main', 'env FOO=1 ls',
  ];
  for (const c of allowed) assert.equal(sre(c).status, 0, c);
  assert.equal(sre('garbage').status, 0);
});

test('sre mode: per-segment rules block the evasions found in review', () => {
  const blocked = [
    ['systemctl status ssh; sudo systemctl restart ssh', 'network'], ['systemctl is-active tailscaled && sudo systemctl restart tailscaled', 'network'],
    ['sudo systemctl stop tailscaled; echo done', 'network'], ['sudo systemctl stop NetworkManager.service;', 'network'],
    ['sudo systemctl stop "ssh"', 'network'], [`sudo systemctl stop 'tailscaled'`, 'network'], ['sudo systemctl stop NetworkManager*', 'network'],
    ['sudo service ssh stop', 'network'], ['sudo service tailscaled restart', 'network'],
    ['sudo ip link set enx9c69d3760cae down', 'network'], ['sudo ip route del default', 'network'], ['sudo ifdown eth0', 'network'],
    ['sudo systemctl --now disable ssh', 'network'], ['sudo iptables -F', 'network'], ['sudo nft flush ruleset', 'network'],
    ['docker volume remove myapp_data', 'data'], ['docker compose down -v;', 'data'], ['docker compose down --volumes', 'data'],
    ['git -C /srv/apps/myapp push --force origin main', 'data'], ['git -C /srv/apps/myapp push -f', 'data'], ['git push -fu origin main', 'data'],
    ['git push --force-with-lease', 'data'], ['cd /srv/apps/myapp && rm -rf backups', 'data'], ['rm -rf ~/projects/myapp/offsite-backup', 'data'],
    ['find /srv/backup -type f -mtime +7 -delete', 'data'], ['find /srv/apps/myapp/backups -name "*.dump" -delete', 'data'],
    ['sudo rm -rf /srv', 'data'], ['sudo rm -rf /srv/apps/myapp', 'data'], ['sudo rm -rf /srv/docker/volumes', 'data'], ['sudo rm -rf /home/operator/', 'data'],
    ['dropdb myapp', 'data'], ['gcloud alpha storage rm -r gs://bucket', 'data'], ['sudo fdisk /dev/nvme0n1', 'data'],
    ['npx neonctl projects delete p1', 'data'], ['gcloud run revisions delete r1', 'data'],
    ['sudo systemctl stop cpu-guc-siniri', 'power'], ['echo 1 > /sys/class/powercap/intel-rapl:0/enabled', 'power'],
    ['sed -E -i s/a/b/ /srv/apps/bots-home/x/bot.json', 'policy'], ['sed --in-place s/a/b/ /srv/apps/bots-home/x/bot.json', 'policy'],
    ['sudo sed -i s/a/b/ /opt/bots/current/guard.mjs', 'policy'], ['echo x > /srv/apps/bots-data/_ctl/oncall/policy.json', 'policy'],
    ['cat /srv/apps/myapp/.env*', 'secrets'], ['cat .env; echo', 'secrets'], ['cat .env|grep X', 'secrets'], ['(cat .env)', 'secrets'],
    ['cat .env>/tmp/x', 'secrets'], ['cat key.pem; echo', 'secrets'], ['sudo cat /proc/$(pidof node)/environ', 'secrets'],
    ['docker exec myapp-api env', 'secrets'], ['docker inspect myapp-api', 'secrets'], ['docker compose config', 'secrets'],
    ['env > /tmp/e', 'secrets'], ['export -p', 'secrets'], ['set', 'secrets'], ['gcloud secrets versions access latest --secret=x', 'secrets'],
    ['gcloud run services describe my-api', 'secrets'], ['gh auth status --show-token', 'secrets'], ['cd ~/.ssh && cat mac_build', 'secrets'],
    ['tar czf /tmp/h.tgz ~/.ssh', 'secrets'], ['echo $CREDENTIALS_DIRECTORY', 'secrets'], ['ls /run/credentials/', 'secrets'],
    ['cat /etc/default/bots', 'secrets'],
  ];
  for (const [c, cat] of blocked) {
    const r = sre(c);
    assert.equal(r.status, 2, c);
    assert.equal(r.stderr, `blocked by platform policy: ${cat}\n`, c);
  }
  const allowed = [
    'sudo truncate -s 0 /var/lib/docker/containers/abc/abc-json.log', 'truncate -s 0 /srv/apps/bots/server.log',
    'docker logs myapp-api 2>&1 | grep -v health | grep -i "shutting down"', 'docker compose -p myapp ps; docker ps -a | grep -v Up | grep -i down',
    'docker compose -f compose.yml down && rsync -av ./dist/ /srv/apps/myapp/dist/',
    'docker run --rm -v /srv/apps/myapp/backups:/b:ro postgres:18 pg_restore -l /b/latest.dump',
    'ls -la /srv/backup/ && rm -f /tmp/restore-test.dump', 'docker rm old-test && tail -n 20 /srv/apps/myapp/backups/backup.log',
    'git push origin main && docker compose -f compose.yml up -d', 'git add -A && git commit -m "fix" && git push; tail -f /dev/null',
    `gcloud logging read 'resource.type="cloud_run_revision" AND textPayload:"delete"' --limit 20`,
    'tailscale status', 'tailscale ping build-mac', 'sudo ufw status verbose', 'sudo iptables -S', 'nmcli -t device status',
    'journalctl -u ufw --since today', 'docker logs myapp-tunnel 2>&1 | grep -i tailscale', 'sudo nft list ruleset',
    'systemctl is-failed ssh', 'systemctl list-unit-files | grep ssh', 'systemctl list-dependencies ssh', 'systemctl -n 50 status ssh',
    'sudo fdisk -l', 'sudo parted -l', 'dd if=/dev/nvme0n1 of=/dev/null bs=1M count=200',
    'systemctl status cpu-guc-siniri', 'journalctl -u cpu-guc-siniri -n 20', 'cat /sys/class/powercap/intel-rapl:0/energy_uj',
    'ls -la /srv/apps/bots-home/ 2>/dev/null', 'cat /srv/apps/bots-home/oncall/CLAUDE.md 2>&1 | head',
    'neon operations list --project-id p1 | grep -i reset', 'cat .env.example', 'journalctl -u bots.service -n 100 > /tmp/bots.log',
    `docker inspect --format '{{.State.Health.Status}}' myapp-api`, 'docker compose -p myapp down && docker compose -p myapp up -d',
  ];
  for (const c of allowed) assert.equal(sre(c).status, 0, c);
});

test('sre mode: keywords, wrappers and whole-command backup rules (second review)', () => {
  const blocked = [
    ['for i in 1 2 3; do sudo tailscale down && break; done', 'network'], ['if ! tailscale status >/dev/null; then sudo tailscale up; fi', 'network'],
    ['(sudo ufw disable)', 'network'], ['timeout 10 sudo ufw disable', 'network'], ['sudo -n tailscale down', 'network'],
    ['sudo systemctl restart ssh>/dev/null', 'network'], ['sudo ip r del default', 'network'], ['sudo ip -4 ro del default', 'network'],
    ['sudo -E env', 'secrets'], ['export', 'secrets'], ['sudo env > /tmp/e', 'secrets'],
    ['echo N | sudo dd of=/sys/class/powercap/intel-rapl:0/constraint_0_power_limit_uw', 'power'],
    ['ls -t /srv/apps/myapp/backups/*.dump | tail -n +8 | xargs rm --', 'data'], [`find /srv/backup -name '*.dump' -mtime +7 | xargs rm -f`, 'data'],
    ['cd /srv/apps/myapp/backups && rm -f *.dump', 'data'], ['mv /srv/backup /tmp/old-backup', 'data'], ['rsync -a --delete /tmp/empty/ /srv/backup/', 'data'],
    ['cd /srv/apps/myapp && if [ -d backups ]; then rm -rf backups; fi', 'data'],
    ['docker compose -p myapp config', 'secrets'], ['docker compose -f compose.yml config', 'secrets'], ['docker-compose config', 'secrets'],
    [`docker inspect -f '{{.Config.Env}}' myapp-api`, 'secrets'], [`docker inspect --format '{{json .Config.Env}}' x`, 'secrets'],
    ['printenv', 'secrets'], ['printenv PATH HOME', 'secrets'], ['printenv ANTHROPIC_API_KEY', 'secrets'],
  ];
  for (const [c, cat] of blocked) {
    const r = sre(c);
    assert.equal(r.status, 2, c);
    assert.equal(r.stderr, `blocked by platform policy: ${cat}\n`, c);
  }
  const allowed = [
    'for u in a b; do curl -s https://$u/health; done', 'if ! tailscale status >/dev/null; then echo down; fi', 'timeout 20 docker ps',
    'ls -la /srv/backup', 'docker run --rm -v /srv/apps/myapp/backups:/b:ro postgres:18 pg_restore -l /b/x.dump',
    `find /var/log -name '*.gz' -mtime +30 -delete`, 'docker compose -p myapp config --services',
    'docker compose -p myapp exec myapp-alloy cat /etc/alloy/config.alloy', 'docker network inspect x', 'docker volume inspect x',
    'printenv PATH', 'sudo -E ls', 'ls -t /srv/apps/myapp/backups | head',
  ];
  for (const c of allowed) assert.equal(sre(c).status, 0, c);
});
