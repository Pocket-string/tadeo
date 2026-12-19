/**
 * Read-only Disk IO diagnostic. Uses ESTIMATED counts (pg stats, no full scan).
 * Run: node scripts/diag-io.mjs
 */
import { readFileSync } from 'node:fs'
import { createClient } from '@supabase/supabase-js'

// ── Load .env.local manually (no dotenv dependency) ──
const env = {}
try {
  for (const line of readFileSync(new URL('../.env.local', import.meta.url), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
} catch (e) {
  console.error('Could not read .env.local:', e.message)
  process.exit(1)
}

const url = env.NEXT_PUBLIC_SUPABASE_URL
const key = env.SUPABASE_SERVICE_ROLE_KEY
if (!url || !key) { console.error('Missing Supabase env'); process.exit(1) }
const sb = createClient(url, key, { auth: { persistSession: false } })

const TABLES = [
  'ohlcv_candles', 'paper_trades', 'live_trades', 'backtest_trades', 'backtest_results',
  'paper_sessions', 'live_sessions', 'paper_session_events', 'live_agent_log',
  'paper_agent_log', 'agent_log', 'strategies', 'autoresearch_runs', 'pipeline_runs',
  'discoveries', 'promotion_events',
]

async function estCount(table) {
  const { count, error } = await sb.from(table).select('*', { count: 'estimated', head: true })
  if (error) return { table, count: null, error: error.message }
  return { table, count }
}

async function main() {
  console.log('\n=== TABLE SIZES (estimated rows) ===')
  const rows = []
  for (const t of TABLES) rows.push(await estCount(t))
  rows.filter(r => r.count !== null).sort((a, b) => b.count - a.count)
    .forEach(r => console.log(`  ${String(r.count).padStart(12)}  ${r.table}`))
  const missing = rows.filter(r => r.count === null)
  if (missing.length) console.log('  (absent/err: ' + missing.map(m => m.table).join(', ') + ')')

  console.log('\n=== ACTIVE SESSIONS ===')
  for (const t of ['paper_sessions', 'live_sessions']) {
    const { count } = await sb.from(t).select('*', { count: 'exact', head: true }).eq('status', 'active')
    console.log(`  ${t}: ${count ?? '?'} active`)
  }

  console.log('\n=== MARKET DATA FRESHNESS (per pair/timeframe) ===')
  const { data, error } = await sb.rpc('get_market_data_summary')
  if (error) {
    console.log('  RPC get_market_data_summary failed:', error.message)
  } else if (data) {
    const now = Date.now()
    data.sort((a, b) => new Date(b.last_ts) - new Date(a.last_ts))
      .forEach(r => {
        const hrs = ((now - new Date(r.last_ts).getTime()) / 3.6e6).toFixed(1)
        console.log(`  ${r.symbol.padEnd(10)} ${String(r.timeframe).padEnd(4)} count=${String(r.count).padStart(7)} last=${r.last_ts} (${hrs}h ago)`)
      })
  }
  console.log('')
}

main().catch(e => { console.error('Fatal:', e.message); process.exit(1) })
