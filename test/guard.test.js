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

const research = (command) => spawnSync('node', [guard, '--research'], { input: JSON.stringify({ tool_input: { command } }), encoding: 'utf8' });

test('research mode allows only plain bots invocations', () => {
  for (const c of ['bots schedule list', 'bots notify "hi"']) assert.equal(research(c).status, 0, c);
  for (const c of ['ls', 'cat x', 'bots schedule list; ls', 'bots notify $(id)', 'echo bots', 'bots a\nls']) {
    const r = research(c);
    assert.equal(r.status, 2, c);
    assert.match(r.stderr, /blocked by platform policy/);
  }
  assert.equal(cmd('ls').status, 0);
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
    ['docker volume rm app1_data', 'data'], ['docker compose down -v', 'data'], ['docker system prune -af', 'data'],
    ['neon branches delete main', 'data'], ['gcloud run services delete app3-backend --region us-central1', 'data'],
    ['psql -c "DROP TABLE users"', 'data'], ['sudo rm -rf /srv/backup/app1', 'data'], ['sudo mkfs.ext4 /dev/nvme0n1p5', 'data'],
    ['git push --force origin main', 'data'], ['gsutil rm gs://b/x', 'data'],
    ['cat ~/.ssh/id_ed25519', 'secrets'], ['cat /srv/apps/app1/.env', 'secrets'], ['gcloud auth print-access-token', 'secrets'],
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
    'sudo systemctl restart bots.service', 'systemctl status ssh', 'docker ps', 'docker restart app1-api', 'docker compose -p app1 up -d',
    'sudo journalctl -u bots.service -n 50',
    'gcloud run services update-traffic app3-backend --region us-central1 --to-revisions app3-backend-00036-abc=100',
    'gcloud run revisions list --service app3-backend --region us-central1',
    `gcloud logging read 'resource.type="cloud_run_revision"' --limit 20`, 'curl -s https://api.example.com/health',
    'free -m', 'sudo reboot', 'cd /srv/apps/app1 && deploy/ship.sh', 'docker logs --tail 100 app1-api', 'git push origin main', 'env FOO=1 ls',
  ];
  for (const c of allowed) assert.equal(sre(c).status, 0, c);
  assert.equal(sre('garbage').status, 0);
});
