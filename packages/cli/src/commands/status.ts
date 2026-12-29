import type { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  QuotaDB,
  predictConsumption,
  loadAppConfig,
  withoutHiddenWindows,
} from '@quota-watch/core';
import { renderQuotaBar, renderPace, renderResetTime, formatTokens } from '../render.js';


export function statusCommand(program: Command): void {
  program
    .command('status')
    .description('Show current quota status for all providers')
    .option('--json', 'Output as JSON')
    .option('-p, --provider <id>', 'Filter to specific provider')
    .action(async (opts: { json?: boolean; provider?: string }) => {
      const dbPath = join(homedir(), '.quota-watch', 'data.db');
      const db = new QuotaDB(dbPath);

      try {
        // Same view as the dashboard: paused providers and windows hidden in
        // config.json stay out (an off switch means neither polled nor shown).
        const providers = db.listProviders();
        const enabledIds = new Set(providers.filter((p) => p.enabled).map((p) => p.id));
        const allSnapshots = db.getLatestSnapshots();
        const snapshots = withoutHiddenWindows(allSnapshots, loadAppConfig().hiddenWindows);
        const hiddenIds = db.hiddenFallbackProviderIds(allSnapshots);
        let rows = snapshots.filter(
          (r) => enabledIds.has(r.providerId) && !hiddenIds.has(r.providerId),
        );
        if (opts.provider) {
          // Users type slugs or the 8-char prefix shown by `config list` —
          // exact-UUID-only matching made this flag silently return nothing.
          const wanted = opts.provider.toLowerCase();
          rows = rows.filter(
            (r) =>
              r.providerId.toLowerCase() === wanted ||
              r.providerId.toLowerCase().startsWith(wanted) ||
              r.providerType.toLowerCase() === wanted,
          );
        }

        if (rows.length === 0) {
          const wanted = opts.provider?.toLowerCase();
          const matches = (p: { id: string; provider: string }) =>
            !wanted ||
            p.id.toLowerCase() === wanted ||
            p.id.toLowerCase().startsWith(wanted) ||
            p.provider.toLowerCase() === wanted;
          const pausedOnly =
            providers.some((p) => !p.enabled && matches(p)) &&
            !providers.some((p) => p.enabled && matches(p));
          const hiddenOnly =
            !pausedOnly &&
            providers.some((p) => p.enabled && hiddenIds.has(p.id) && matches(p)) &&
            !providers.some((p) => p.enabled && !hiddenIds.has(p.id) && matches(p));
          const pollError = providers
            .filter((p) => p.enabled && !hiddenIds.has(p.id) && matches(p))
            .map((p) => db.getPollState(p.id))
            .find((ps) => ps && ps.lastStatus !== 'ok' && ps.lastStatus !== 'rate_limited' && ps.lastError)
            ?.lastError;
          const message = pausedOnly
            ? opts.provider
              ? 'Provider is paused — enable it in /setup'
              : 'No active providers — enable channels in /setup'
            : hiddenOnly
              ? opts.provider
                ? 'Provider is on standby — shown when the fallback switches'
                : 'No active providers — all channels are on fallback standby'
              : pollError
                ? `Collection failed: ${pollError}`
                : 'No data. Run: quota-watch daemon start';
          if (opts.json) {
            console.log(JSON.stringify({ snapshots: [], message }, null, 2));
          } else if (pausedOnly) {
            console.log(chalk.yellow(opts.provider ? 'Provider is paused.' : 'No active providers.'));
            console.log(chalk.dim('Enable channels in'), chalk.bold('/setup'));
          } else if (hiddenOnly) {
            console.log(chalk.yellow(opts.provider ? 'Provider is on standby.' : 'No active providers.'));
            console.log(chalk.dim('It is shown automatically when the fallback switches.'));
          } else if (pollError) {
            console.log(chalk.red('Collection failed:'));
            console.log(chalk.dim(pollError));
          } else {
            console.log(chalk.yellow('No data yet.'));
            console.log(chalk.dim('Run:'), chalk.bold('quota-watch daemon start'));
          }
          return;
        }

        if (opts.json) {
          console.log(JSON.stringify({ snapshots: rows }, null, 2));
          return;
        }

        // Render table
        const table = new Table({
          head: [
            chalk.cyan('Provider'),
            chalk.cyan('Window'),
            chalk.cyan('Bar'),
            chalk.cyan('Used'),
            chalk.cyan('Total/Left'),
            chalk.cyan('Pace'),
            chalk.cyan('Reset'),
          ],
          style: { head: [], border: [] },
          colWidths: [20, 16, 30, 12, 12, 14, 16],
        });

        // Run predictions for each row. A balance window that also reports
        // cumulative usage (OpenRouter, AIHubMix) keeps its prediction. A
        // balance-only window (Colab, Dreamina, LibTV's account pool) has
        // used=0 by design — a burn rate derived from its balance snapshots
        // would need top-up/grant/negative-balance special cases, so skip it.
        const predictions = new Map<string, ReturnType<typeof predictConsumption>>();
        for (const row of rows) {
          if (row.windowKind === 'balance' && row.used === 0) continue;
          // An exhausted (or over-limit) window has no future to predict;
          // a negative remainder would otherwise print a negative countdown.
          // remainingPct keeps sub-cent precision that rounded used/total lose.
          if (row.remainingPct <= 0) continue;
          const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
          const snapshots = db.getSnapshots(row.providerId, row.windowName, since);
          const pred = predictConsumption(snapshots, row.used, row.total, row.resetAt);
          predictions.set(`${row.providerId}:${row.windowName}`, pred);
        }

        for (const row of rows) {
          // Balance windows (PAYG / CU): headline the remaining balance, skip
          // the quota bar and pace — there is no reset cycle to pace against.
          const isBalance = row.windowKind === 'balance';
          const remaining = Math.max(0, row.total - row.used);
          const money = row.unit === 'cny' ? '¥' : row.unit === 'usd' ? '$' : '';
          const isCu = row.unit === 'cu';
          const isBalanceCredits = isBalance && row.unit === 'credits' && row.used === 0;
          const usedStr = isBalance && (money || isCu || isBalanceCredits)
            ? chalk.dim('—')
            : isCu
              ? `${row.used.toFixed(2)} CU`
              : formatTokens(row.used);
          const totalStr = isBalance && money
            ? `${money}${remaining.toFixed(2)}`
            : isCu
              ? `${(isBalance ? remaining : row.total).toFixed(2)} CU`
              : formatTokens(row.total);
          const bar = isBalance ? chalk.dim('—') : renderQuotaBar(row.remainingPct, 16);

          const pred = predictions.get(`${row.providerId}:${row.windowName}`);
          const paceStr = isBalance
            ? chalk.dim('—')
            : row.remainingPct <= 0
              ? chalk.red('exhausted')
              : renderPace(pred?.pace ?? 0);

          const resetStr = isBalance ? chalk.dim('—') : renderResetTime(row.resetAt);

          table.push([
            chalk.bold(row.displayName),
            chalk.dim(row.windowName),
            bar,
            `${usedStr}`,
            `${totalStr}`,
            paceStr,
            resetStr,
          ]);
        }

        console.log('');
        console.log(chalk.bold('  Quota Status'));
        console.log(table.toString());

        // Prediction summary
        let hasPrediction = false;
        for (const row of rows) {
          const pred = predictions.get(`${row.providerId}:${row.windowName}`);
          if (pred && pred.exhaustionAt && pred.hoursRemaining !== Infinity) {
            if (!hasPrediction) {
              console.log(chalk.bold('  Predictions'));
              hasPrediction = true;
            }
            const hours = pred.hoursRemaining.toFixed(1);
            const emoji = pred.willExhaustBeforeReset ? '⚠️' : '✅';
            console.log(`  ${emoji} ${row.displayName} / ${row.windowName}: ~${hours}h until exhaustion`);
          }
        }

        // Summary line — rows are name-sorted, so rows[0] is NOT the newest;
        // take the max timestamp across all rows.
        const newest = rows.reduce((a, b) => (a.timestamp > b.timestamp ? a : b));
        const ago = formatTimeAgo(new Date(newest.timestamp));
        console.log(chalk.dim(`  Last updated: ${ago}`));

        const matchedTypes = new Set(rows.map((r) => r.providerType));
        const showTokens = !opts.provider || matchedTypes.size === 1;
        const tokenProvider = opts.provider && matchedTypes.size === 1 ? [...matchedTypes][0] : undefined;
        if (showTokens) {
          const weekTokens = db.queryTokenSummary({ range: '7d', provider: tokenProvider });
          if (weekTokens.totals.calls > 0) {
            const anchorMs = Date.parse(weekTokens.until);
            const localNow = new Date(
              (Number.isFinite(anchorMs) ? anchorMs : Date.now()) + weekTokens.tzOffsetMin * 60_000,
            );
            const todayKey = `${localNow.getUTCFullYear()}-${String(localNow.getUTCMonth() + 1).padStart(2, '0')}-${String(localNow.getUTCDate()).padStart(2, '0')}`;
            const todayTotal = weekTokens.byDay.find((b) => b.day === todayKey)?.totalTokens ?? 0;
            console.log(
              chalk.dim(
                `  Tokens: today ${formatTokens(todayTotal)} · 7d ${formatTokens(weekTokens.totals.totalTokens)} (${weekTokens.byHost.length} host${weekTokens.byHost.length === 1 ? '' : 's'}) — run 'quota-watch tokens' for breakdown`,
              ),
            );
          }
        }
        console.log('');
      } finally {
        db.close();
      }
    });
}

function formatTimeAgo(date: Date): string {
  const diffMs = Date.now() - date.getTime();
  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}
