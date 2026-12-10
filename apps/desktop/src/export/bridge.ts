// MasterBoardBridge (SPEC §J, D1, SEAMS.md).
// Disabled in V1 (nothing leaves the Mac); dryRun writes sync-request.json;
// ping() checks reachability with a 500 ms timeout and never throws.

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ExportResult, MasterBoardBridge } from '../shared/contracts';

export interface MasterBoardBridgeOptions {
  enabled: boolean;
  baseUrl: string;
  home: string;
  fetchImpl?: typeof fetch;
  pingTimeoutMs?: number;
}

const DEFAULT_PING_TIMEOUT_MS = 500;

export function createMasterBoardBridge(opts: MasterBoardBridgeOptions): MasterBoardBridge {
  const baseUrl = opts.baseUrl.replace(/\/$/, '');
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const pingTimeoutMs = opts.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS;

  return {
    enabled: opts.enabled,

    async ping(): Promise<{ reachable: boolean }> {
      const controller = new AbortController();
      const timer = globalThis.setTimeout(() => controller.abort(), pingTimeoutMs);
      try {
        const res = await fetchImpl(`${baseUrl}/health`, {
          method: 'GET',
          signal: controller.signal,
        });
        return { reachable: res.ok };
      } catch {
        return { reachable: false };
      } finally {
        globalThis.clearTimeout(timer);
      }
    },

    async sync(
      bundle: ExportResult,
      syncOpts?: { dryRun?: boolean },
    ): Promise<{ status: 'disabled' | 'dry-run' | 'sent'; requestPath?: string }> {
      const targetUrl = `${baseUrl}/api/openclicky/import`;

      if (syncOpts?.dryRun) {
        const outDir = bundle.bundleDir || path.join(opts.home, 'exports');
        mkdirSync(outDir, { recursive: true });
        const requestPath = path.join(outDir, 'sync-request.json');
        const payload = {
          schemaVersion: 1,
          dryRun: true,
          targetUrl,
          createdAt: new Date().toISOString(),
          sessionId: bundle.sessionId,
          bundleDir: bundle.bundleDir,
          manifestPath: bundle.manifestPath,
          fileCount: bundle.fileCount,
        };
        writeFileSync(requestPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
        return { status: 'dry-run', requestPath };
      }

      if (!opts.enabled) {
        return { status: 'disabled' };
      }

      // V2 live HTTP sync path (unreachable when enabled=false in V1).
      const controller = new AbortController();
      const timer = globalThis.setTimeout(() => controller.abort(), 5000);
      try {
        const res = await fetchImpl(targetUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: bundle.sessionId,
            bundleDir: bundle.bundleDir,
            manifestPath: bundle.manifestPath,
            fileCount: bundle.fileCount,
          }),
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`Master Board sync returned HTTP ${res.status}`);
        }
        return { status: 'sent' };
      } finally {
        globalThis.clearTimeout(timer);
      }
    },
  };
}
