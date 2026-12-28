#!/usr/bin/env node
/**
 * Smoke-test command loading without a Discord login.
 * Loads prefix + slash modules the same way BenderBot.js does (via klaw),
 * then exercises /markov against empty and trained SQLite DBs.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { InteractionContextType } from 'discord.js'
import klaw from 'klaw'
import Database from '../db/db.js'
import Markov from '../slashcommands/fun/markov.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..')
const DATA_DIR = path.join(ROOT, 'data')
const EMPTY_MSG = "I haven't learned enough words yet."

function collectJsFiles(dir) {
  return new Promise((resolve, reject) => {
    const files = []
    klaw(dir)
      .on('data', (item) => {
        const cmdFile = path.parse(item.path)
        if (!cmdFile.ext || cmdFile.ext !== '.js') return
        files.push(cmdFile)
      })
      .on('end', () => resolve(files))
      .on('error', reject)
  })
}

async function loadJsModules(relDir) {
  const loaded = []
  const errors = []
  const mockClient = { logger: { log() {} } }
  for (const cmdFile of await collectJsFiles(path.join(ROOT, relDir))) {
    const filePath = path.join(cmdFile.dir, `${cmdFile.name}${cmdFile.ext}`)
    try {
      const mod = await import(pathToFileURL(filePath).href)
      const Cmd = mod.default
      const props = new Cmd(mockClient)
      loaded.push({
        name: props.help?.name,
        file: path.relative(ROOT, filePath),
        data: props.data ? props.data.toJSON() : null,
      })
    } catch (e) {
      errors.push(`${path.relative(ROOT, filePath)}: ${e && e.stack ? e.stack : e}`)
    }
  }
  return { loaded, errors }
}

function mockInteraction({ guild, word }) {
  const replies = []
  return {
    guild,
    options: {
      getString(name) {
        return name === 'word' ? word : null
      },
    },
    replies,
    async reply(payload) {
      if (!payload || typeof payload.content !== 'string' || !payload.content.trim()) {
        throw new Error('Discord rejects empty interaction content')
      }
      replies.push(payload)
      return payload
    },
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function main() {
  const failures = []
  const pass = (label) => console.log(`PASS  ${label}`)
  const fail = (label, err) => {
    failures.push(`${label}: ${err && err.message ? err.message : err}`)
    console.error(`FAIL  ${label}: ${err && err.stack ? err.stack : err}`)
  }

  try {
    assert(!fs.existsSync(path.join(ROOT, 'commands/fun/Markov.js')), 'commands/fun/Markov.js should be deleted')
    assert(!fs.existsSync(path.join(ROOT, 'commands/util/Status.js')), 'commands/util/Status.js should be deleted')
    pass('prefix Markov.js and Status.js deleted')
  } catch (e) {
    fail('prefix Markov.js and Status.js deleted', e)
  }

  let slash
  try {
    slash = await loadJsModules('slashcommands')
    if (slash.errors.length) throw new Error(slash.errors.join('\n'))
    const names = slash.loaded.map((c) => c.name).sort()
    console.log(`Loaded ${slash.loaded.length} slash commands: ${names.join(', ')}`)
    const help = slash.loaded.find((c) => c.name === 'help')
    assert(help, '/help module did not load')
    assert(help.data?.name === 'help', 'slash payload name is not help')
    const commandOpt = (help.data.options || []).find((o) => o.name === 'command')
    const categoryOpt = (help.data.options || []).find((o) => o.name === 'category')
    assert(commandOpt?.autocomplete, '/help command option should autocomplete')
    assert(categoryOpt, '/help should offer a category option')
    pass('slash command load + /help schema')

    const markov = slash.loaded.find((c) => c.name === 'markov')
    assert(markov, '/markov module did not load')
    assert(markov.data?.name === 'markov', 'slash payload name is not markov')
    const configCmd = slash.loaded.find((c) => c.name === 'config')
    assert(configCmd, '/config module did not load')
    const overview = (configCmd.data.options || []).find((o) => o.name === 'overview')
    assert(overview, '/config overview subcommand is missing')
    assert((overview.options || []).some((o) => o.name === 'format'), 'overview format option is missing')
    assert((overview.options || []).some((o) => o.name === 'log'), 'overview log option is missing')
    const wordOpt = (markov.data.options || []).find((o) => o.name === 'word')
    assert(wordOpt, 'missing required word option')
    assert(wordOpt.required, 'word option must be required')
    assert(!(markov.data.options || []).some((o) => o.name === 'train' || (o.options || []).some((s) => s.name === 'train')), 'train subcommand must not exist')
    pass('slash command load + /markov schema')
  } catch (e) {
    fail('slash command load + /markov schema', e)
  }

  try {
    const context = slash && slash.loaded.find((c) => c.name === 'context')
    assert(context, '/context module did not load')
    assert(context.data?.name === 'context', 'slash payload name is not context')
    const subcommands = (context.data.options || []).map((o) => o.name)
    for (const name of ['add', 'attach', 'set', 'list', 'preview', 'refresh', 'remove', 'clear', 'detach', 'status']) {
      assert(subcommands.includes(name), `/context missing subcommand ${name}`)
    }
    pass('slash command load + /context schema')
  } catch (e) {
    fail('slash command load + /context schema', e)
  }

  try {
    const usage = slash && slash.loaded.find((c) => c.name === 'usage')
    assert(usage, '/usage module did not load')
    assert(usage.data?.name === 'usage', 'slash payload name is not usage')
    assert(usage.data?.default_member_permissions, '/usage should be admin-only')
    assert(
      Array.isArray(usage.data?.contexts) &&
        usage.data.contexts.length === 1 &&
        usage.data.contexts[0] === InteractionContextType.Guild,
      '/usage should be guild-only'
    )
    const allOpt = (usage.data.options || []).find((o) => o.name === 'all')
    assert(allOpt, '/usage missing all option')
    pass('slash command load + /usage schema')
  } catch (e) {
    fail('slash command load + /usage schema', e)
  }

  try {
    const status = slash && slash.loaded.find((c) => c.name === 'status')
    assert(status, '/status module did not load')
    assert(status.data?.name === 'status', 'slash payload name is not status')
    assert(status.data?.default_member_permissions, '/status should be admin-only')
    assert(
      Array.isArray(status.data?.contexts) &&
        status.data.contexts.length === 1 &&
        status.data.contexts[0] === InteractionContextType.Guild,
      '/status should be guild-only'
    )
    const statusAll = (status.data.options || []).find((o) => o.name === 'all')
    assert(statusAll, '/status missing all option')
    pass('slash command load + /status schema')
  } catch (e) {
    fail('slash command load + /status schema', e)
  }

  try {
    const statusupdate = slash && slash.loaded.find((c) => c.name === 'statusupdate')
    assert(statusupdate, '/statusupdate module did not load')
    assert(statusupdate.data?.name === 'statusupdate', 'slash payload name is not statusupdate')
    assert(statusupdate.data?.default_member_permissions, '/statusupdate should default to admin permissions')
    const typeOpt = (statusupdate.data.options || []).find((o) => o.name === 'type')
    const activityOpt = (statusupdate.data.options || []).find((o) => o.name === 'activity')
    const urlOpt = (statusupdate.data.options || []).find((o) => o.name === 'url')
    assert(typeOpt?.required, '/statusupdate missing required type option')
    assert(activityOpt?.required, '/statusupdate missing required activity option')
    assert(urlOpt && !urlOpt.required, '/statusupdate missing optional url option')
    const choiceValues = (typeOpt.choices || []).map((choice) => choice.value)
    for (const name of ['PLAYING', 'LISTENING', 'WATCHING', 'STREAMING', 'COMPETING']) {
      assert(choiceValues.includes(name), `/statusupdate missing type choice ${name}`)
    }
    assert(!choiceValues.includes('CUSTOM'), '/statusupdate should not offer Custom')
    pass('slash command load + /statusupdate schema')
  } catch (e) {
    fail('slash command load + /statusupdate schema', e)
  }

  try {
    const prefix = await loadJsModules('commands')
    if (prefix.errors.length) throw new Error(prefix.errors.join('\n'))
    const names = prefix.loaded.map((c) => c.name)
    console.log(`Loaded ${prefix.loaded.length} prefix commands: ${names.sort().join(', ')}`)
    assert(!names.includes('markov'), 'prefix markov command should be gone')
    assert(!names.includes('chain'), 'prefix chain alias command should be gone')
    assert(!names.includes('status'), 'prefix status command should be gone')
    assert(!fs.existsSync(path.join(ROOT, 'commands/util/Status.js')), 'commands/util/Status.js should be deleted')
    pass('prefix commands no longer include markov/chain/status')
  } catch (e) {
    fail('prefix commands no longer include markov/chain/status', e)
  }

  fs.mkdirSync(DATA_DIR, { recursive: true })
  const dbs = {}
  const client = {
    getDatabase(id) {
      const key = String(id)
      if (!dbs[key]) dbs[key] = new Database(id)
      return dbs[key]
    },
    getSettings() {
      return { markovLevel: '4' }
    },
    logger: {
      log(content, type) {
        if (type === 'error') console.error('logger', content)
      },
    },
  }
  const cmd = new Markov(client)

  try {
    const interaction = mockInteraction({ guild: null, word: 'hello' })
    await cmd.execute(interaction)
    assert(interaction.replies.length === 1, 'DM empty-chain should reply once')
    assert(interaction.replies[0].content === EMPTY_MSG, `DM empty-chain expected fallback, got ${JSON.stringify(interaction.replies[0].content)}`)
    pass('DM /markov with empty chain replies instead of failing')
  } catch (e) {
    fail('DM /markov with empty chain replies instead of failing', e)
  }

  try {
    const guild = { id: 'smoke-empty-guild' }
    const interaction = mockInteraction({ guild, word: 'hello' })
    await cmd.execute(interaction)
    assert(interaction.replies.length === 1, 'empty guild should reply once')
    assert(interaction.replies[0].content === EMPTY_MSG, `empty guild expected fallback, got ${JSON.stringify(interaction.replies[0].content)}`)
    pass('guild /markov with empty chain replies instead of failing')
  } catch (e) {
    fail('guild /markov with empty chain replies instead of failing', e)
  }

  try {
    const guild = { id: 'smoke-trained-guild' }
    const db = client.getDatabase(guild.id)
    db.markovInput('hello world this is a test of the markov chain generator')
    db.markovInput('hello there friend how are you doing today')
    db.markovInput('hello again from the trained smoke test corpus')
    const interaction = mockInteraction({ guild, word: 'Hello' })
    await cmd.execute(interaction)
    assert(interaction.replies.length === 1, 'trained guild should reply once')
    const content = interaction.replies[0].content
    assert(content !== EMPTY_MSG, `trained chain should generate a sentence, got fallback: ${JSON.stringify(content)}`)
    assert(content.toLowerCase().includes('hello'), `generated sentence should start from seed hello, got ${JSON.stringify(content)}`)
    console.log(`Generated: ${content}`)
    pass('guild /markov with trained chain generates a sentence')
  } catch (e) {
    fail('guild /markov with trained chain generates a sentence', e)
  }

  if (failures.length) {
    console.error(`\n${failures.length} smoke check(s) failed`)
    process.exit(1)
  }
  console.log('\nAll smoke checks passed')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
