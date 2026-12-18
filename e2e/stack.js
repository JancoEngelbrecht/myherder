// The Docker side of the production-stack test (Phase 26.T): build context, compose
// calls, ports and teardown. Only the compose project `mh-prod-e2e` is ever touched.
const { spawnSync } = require('child_process')
const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const DIR = path.join(ROOT, 'docker', 'prod-e2e')
const BUILD = path.join(DIR, 'build')
const COMPOSE = path.join(DIR, 'docker-compose.yml')
const PROJECT = 'mh-prod-e2e'
const SUPER_PASSWORD = 'e2e-super-password'

function run(cmd, args, opts = {}) {
  // timeout: a hung docker command fails the run loudly instead of hanging it
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, SUPER_ADMIN_PASSWORD: SUPER_PASSWORD },
    timeout: 600000,
    ...opts,
  })
  if (res.error) throw res.error
  return res
}

const compose = (args, opts) =>
  run('docker', ['compose', '-p', PROJECT, '-f', COMPOSE, ...args], opts)

function mustCompose(args) {
  const res = compose(args)
  if (res.status !== 0) {
    throw new Error(`docker compose ${args.join(' ')} failed:\n${res.stdout}\n${res.stderr}`)
  }
  return res.stdout.trim()
}

function hostPort(service, containerPort) {
  const out = mustCompose(['port', service, String(containerPort)])
  return Number(out.split('\n')[0].split(':').pop())
}

function dockerAvailable() {
  return run('docker', ['info', '--format', '{{.ServerVersion}}']).status === 0
}

/** The client is built fresh from the source into the ignored build folder (client/dist stays). */
function buildClient(outDir) {
  const res = run(
    process.execPath,
    [
      path.join(ROOT, 'client', 'node_modules', 'vite', 'bin', 'vite.js'),
      'build',
      '--outDir',
      outDir,
      '--emptyOutDir',
    ],
    { cwd: path.join(ROOT, 'client') }
  )
  if (res.status !== 0) throw new Error(`client build failed:\n${res.stdout}\n${res.stderr}`)
}

/** What the deploy tarball ships, in docker/prod-e2e/build (ignored by git). */
function prepareBuild({ dist }) {
  fs.rmSync(BUILD, { recursive: true, force: true })
  fs.mkdirSync(BUILD, { recursive: true })
  const tsc = run(process.execPath, [
    path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
    '-p',
    'server/tsconfig.json',
    '--outDir',
    path.join(BUILD, 'dist'),
  ])
  if (tsc.status !== 0) throw new Error(`tsc failed:\n${tsc.stdout}\n${tsc.stderr}`)
  for (const file of ['package.json', 'package-lock.json', 'knexfile.js', 'app.js']) {
    fs.copyFileSync(path.join(ROOT, file), path.join(BUILD, file))
  }
  fs.cpSync(path.join(ROOT, 'server', 'migrations'), path.join(BUILD, 'server', 'migrations'), {
    recursive: true,
  })
  fs.cpSync(
    path.join(ROOT, 'server', 'seeds', 'production'),
    path.join(BUILD, 'server', 'seeds', 'production'),
    { recursive: true }
  )
  const clientOut = path.join(BUILD, 'client', 'dist')
  if (dist) {
    if (!fs.existsSync(path.join(dist, 'index.html'))) throw new Error(`No index.html in ${dist}`)
    fs.cpSync(dist, clientOut, { recursive: true })
  } else {
    buildClient(clientOut)
  }
  fs.copyFileSync(path.join(DIR, 'Dockerfile'), path.join(BUILD, 'Dockerfile'))
}

/** Image, database, migrations (like the deploy), super admin; returns the host ports. */
function start() {
  mustCompose(['build', 'app'])
  mustCompose(['up', '-d', 'db'])
  return {
    dbPort: hostPort('db', 3306),
    migrate() {
      const run1 = (args) => mustCompose(['run', '--rm', '--no-deps', 'app', ...args])
      run1(['npx', 'knex', 'migrate:latest', '--env', 'production'])
      run1(['npx', 'knex', 'seed:run', '--env', 'production'])
    },
    startApp() {
      mustCompose(['up', '-d', 'app'])
      return hostPort('app', 3000)
    },
  }
}

const logs = () => compose(['logs', '--no-color', '--tail', '80', 'app']).stdout

/** Everything of this project: containers, volumes, network, images built for it. */
function teardown() {
  const down = compose(['down', '-v', '--remove-orphans', '--rmi', 'local'])
  if (down.status !== 0) console.error('compose down failed:', down.stderr)
  fs.rmSync(BUILD, { recursive: true, force: true })
  return down.status === 0
}

module.exports = {
  SUPER_PASSWORD,
  dockerAvailable,
  prepareBuild,
  start,
  logs,
  teardown,
  mustCompose,
}
