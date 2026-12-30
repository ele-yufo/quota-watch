import type { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  QuotaDB,
  ingestLocalTokenLogsAsync,
  type TokenRange,
} from '@quota-watch/core';
import { formatTokens } from '../render.js';

function parseRange(raw?: string): TokenRange | null {
  const norm = (raw ?? '7d').trim().toLowerCase();
  if (norm === 'today' || norm === '7d' || norm === '30d' || norm === 'all') return norm;
  return null;
}

function pct(part: number, whole: number): string {
  if (whole <= 0) return '0%';
  return `${((part / whole) * 100).toFixed(1)}%`;
}

export function tokensCommand(program: Command): void {
  program
    .command('tokens')
    .description('Show LLM token consumption across providers, models, projects, and hosts')
    .option('-r, --range <range>', 'Time range: today | 7d | 30d | all', '7d')
    .option('-p, --provider <slug>', 'Filter to a specific provider (e.g. claude, codex, antigravity)')
    .option('-H, --host <name>', 'Filter to a specific host (e.g. MacBook-Pro, 2080TI)')
    .option('--scan', 'Run an incremental local log scan before querying')
    .option('--json', 'Output raw summary as JSON')
    .action(
      async (opts: {
        range?: string;
        provider?: string;
        host?: string;
        scan?: boolean;
        json?: boolean;
      }) => {
        const range = parseRange(opts.range);
        if (!range) {
          console.error(
            chalk.red(`Invalid --range "${opts.range}". Expected one of: today, 7d, 30d, all.`),
          );
          process.exitCode = 1;
          return;
        }
        const dbPath = join(homedir(), '.quota-watch', 'data.db');
        const db = new QuotaDB(dbPath);
        try {
          if (opts.scan) {
            const res = await ingestLocalTokenLogsAsync(db);
            if (!opts.json) {
              console.log(
                chalk.dim(
                  `Scanned ${res.host}: ${res.filesScanned} files (+${res.inserted} new, ${res.updated} updated)`,
                ),
              );
            }
          }

          const summary = db.queryTokenSummary({
            range,
            provider: opts.provider,
            host: opts.host,
          });

          if (opts.json) {
            console.log(JSON.stringify(summary, null, 2));
            return;
          }

          const { totals } = summary;
          const scopeParts = [range.toUpperCase()];
          if (opts.provider) scopeParts.push(`provider=${opts.provider}`);
          if (opts.host) scopeParts.push(`host=${opts.host}`);

          console.log('');
          console.log(chalk.bold(`  LLM Token Usage (${scopeParts.join(' · ')})`));

          if (totals.calls === 0) {
            console.log(chalk.yellow('  No token events recorded in this range.'));
            console.log(chalk.dim('  Tip: run `quota-watch tokens --scan` to scan local CLI logs.'));
            console.log('');
            return;
          }

          const totalInputPool = totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens;
          const writePart =
            totals.cacheWriteTokens > 0 ? ` · write ${formatTokens(totals.cacheWriteTokens)}` : '';
          console.log(
            `  Total: ${chalk.bold.cyan(formatTokens(totals.totalTokens))}  ` +
              `Eq: ${chalk.bold.green(formatTokens(totals.equivalentTokens))} ` +
              chalk.dim(`(~$${totals.estimatedCostUsd.toFixed(2)} API eq.)  `) +
              chalk.dim(
                `(in ${formatTokens(totals.inputTokens)} · out ${formatTokens(totals.outputTokens)} · cache ${formatTokens(totals.cacheReadTokens)} [${pct(totals.cacheReadTokens, totalInputPool)} hit]${writePart} · ${totals.calls.toLocaleString()} turns)`,
              ),
          );

          // By Provider (ranked by Equivalent Tokens / API-equivalent value to match leading columns)
          const pTable = new Table({
            head: [
              chalk.cyan('Provider'),
              chalk.cyan('Eq. Tokens'),
              chalk.cyan('API Eq.'),
              chalk.cyan('Eq. Share'),
              chalk.cyan('Raw Total'),
              chalk.cyan('Input'),
              chalk.cyan('Output'),
              chalk.cyan('Cache Read'),
              chalk.cyan('Cache Write'),
              chalk.cyan('Turns'),
            ],
            style: { head: [], border: [] },
          });
          const providersByEq = [...summary.byProvider].sort(
            (a, b) => b.equivalentTokens - a.equivalentTokens || b.totalTokens - a.totalTokens,
          );
          for (const row of providersByEq) {
            pTable.push([
              chalk.bold(row.displayName),
              formatTokens(row.equivalentTokens),
              `$${row.estimatedCostUsd.toFixed(2)}`,
              pct(row.equivalentTokens, totals.equivalentTokens),
              formatTokens(row.totalTokens),
              formatTokens(row.inputTokens),
              formatTokens(row.outputTokens),
              formatTokens(row.cacheReadTokens),
              formatTokens(row.cacheWriteTokens),
              row.calls.toLocaleString(),
            ]);
          }
          console.log(pTable.toString());

          // Top Models (top 10)
          if (summary.byModel.length > 0) {
            const mTable = new Table({
              head: [
                chalk.cyan('Model'),
                chalk.cyan('Provider'),
                chalk.cyan('Total'),
                chalk.cyan('Input'),
                chalk.cyan('Output'),
                chalk.cyan('Cache Read'),
                chalk.cyan('Cache Write'),
                chalk.cyan('Turns'),
              ],
              style: { head: [], border: [] },
            });
            for (const row of summary.byModel.slice(0, 10)) {
              mTable.push([
                row.model,
                chalk.dim(row.provider),
                formatTokens(row.totalTokens),
                formatTokens(row.inputTokens),
                formatTokens(row.outputTokens),
                formatTokens(row.cacheReadTokens),
                formatTokens(row.cacheWriteTokens),
                row.calls.toLocaleString(),
              ]);
            }
            console.log(chalk.bold('\n  Top Models'));
            console.log(mTable.toString());
          }

          // Top Projects (top 8)
          if (summary.byProject.length > 0) {
            const prTable = new Table({
              head: [
                chalk.cyan('Project'),
                chalk.cyan('Total'),
                chalk.cyan('Share'),
                chalk.cyan('Providers'),
                chalk.cyan('Turns'),
              ],
              style: { head: [], border: [] },
            });
            for (const row of summary.byProject.slice(0, 8)) {
              prTable.push([
                row.project,
                formatTokens(row.totalTokens),
                pct(row.totalTokens, totals.totalTokens),
                chalk.dim(row.providers.join(', ')),
                row.calls.toLocaleString(),
              ]);
            }
            console.log(chalk.bold('\n  Top Projects'));
            console.log(prTable.toString());
          }

          // By Host (when multiple hosts exist)
          if (summary.byHost.length > 1) {
            const hTable = new Table({
              head: [
                chalk.cyan('Host'),
                chalk.cyan('Total'),
                chalk.cyan('Share'),
                chalk.cyan('Turns'),
              ],
              style: { head: [], border: [] },
            });
            for (const row of summary.byHost) {
              hTable.push([
                chalk.bold(row.host),
                formatTokens(row.totalTokens),
                pct(row.totalTokens, totals.totalTokens),
                row.calls.toLocaleString(),
              ]);
            }
            console.log(chalk.bold('\n  By Host'));
            console.log(hTable.toString());
          }
          console.log('');
        } finally {
          db.close();
        }
      },
    );
}
