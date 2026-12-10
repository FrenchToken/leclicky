import type { MultimodalTier } from '@leclicky/core/multimodal';
import { resolveAntigravityBinary } from './providers/antigravity.js';
import type { LeClickyRuntime } from './runtime.js';
import type { ModelProviderId, ModelRunRequest, ModelRunResult } from './types.js';

type BackgroundTier = Exclude<MultimodalTier, 'realtime'>;
export type TierModelRequest = Pick<ModelRunRequest, 'prompt' | 'system' | 'images' | 'maxOutputTokens' | 'signal'> & {
  model?: string;
  depth?: 'balanced' | 'deep';
  jsonSchema?: NonNullable<ModelRunRequest['jsonSchema']>;
};
export type TierModelResult = Pick<ModelRunResult, 'provider' | 'model' | 'text' | 'durationMs'> & { tier: BackgroundTier };
export interface TierTelemetry {
  tier: MultimodalTier | 'unknown';
  provider: ModelProviderId | 'host';
  model: string | null;
  toolName: string;
  durationMs: number;
  status: 'completed' | 'failed' | 'rejected';
}
export interface TierValidator<T> { parse(input: unknown): T }
export interface TierTool<Context, Args, Output> {
  tier: MultimodalTier;
  args: TierValidator<Args>;
  output: TierValidator<Output>;
  authorize(ctx: Context, args: Args): boolean | Promise<boolean>;
  execute(ctx: Context, args: Args, runModel: (req: TierModelRequest) => Promise<TierModelResult>): Output | Promise<Output>;
}
export interface TierJobExecutor {
  run<T>(tool: { toolName: string; tier: BackgroundTier }, execute: () => Promise<T>): Promise<T>;
}

/** Retains each schema's argument and output types in heterogeneous registries. */
export function defineTierTool<C, A, O>(tool: TierTool<C, A, O>): TierTool<C, A, O> { return tool; }

const defaultSchema = {
  name: 'vision_result',
  schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
};

/** Only dispatch is model-facing. runTierModel and all routing configuration are server-side capabilities. */
export function createTierRouter<C, A extends Record<string, unknown>, O extends Record<string, unknown>>(opts: {
  runtime: { config: LeClickyRuntime['config']; models: Pick<LeClickyRuntime['models'], 'run' | 'status'> };
  tools: { [K in keyof A]: TierTool<C, A[K], unknown> }
    & { [K in keyof O]: Pick<TierTool<C, never, O[K]>, 'output' | 'execute'> };
  jobs?: TierJobExecutor;
  onTelemetry?: (event: TierTelemetry) => void;
  deepFallback?: Exclude<ModelProviderId, 'antigravity'>;
}) {
  const outputs: { [K in keyof O]: { output: TierValidator<O[K]> } } = opts.tools;
  const { runtime } = opts;
  const { config } = runtime;

  async function fallbackProvider(): Promise<ModelProviderId> {
    const fallback = opts.deepFallback ?? config.defaultModelProvider;
    if (fallback !== 'auto' && fallback !== 'antigravity') return fallback;
    const status = await runtime.models.status();
    if (status.openai.ready) return 'openai';
    if (status.local.ready) return 'local';
    if (status.claudeCode.ready) return 'claude-code';
    if (status.codex.ready) return 'codex';
    throw new Error('No deep model provider available');
  }

  async function runTierModel(tier: BackgroundTier, req: TierModelRequest, toolName: string = tier): Promise<TierModelResult> {
    const start = performance.now();
    if (tier !== 'vlm' && tier !== 'deep') throw new Error('Unknown model tier');
    const depth = req.depth ?? 'deep';
    // Build requests from host-approved fields. Credentials, endpoints, workspace and sandbox are runtime policy.
    const request: ModelRunRequest = {
      prompt: req.prompt, system: req.system, signal: req.signal, maxOutputTokens: req.maxOutputTokens,
      store: false, sandboxed: true, depth: tier === 'vlm' ? 'fast' : depth,
    };
    const run = async (provider: ModelProviderId, model?: string): Promise<TierModelResult> => {
      const attempt = performance.now();
      req.signal?.throwIfAborted();
      try {
        const result = await runtime.models.run({ ...request, provider, model });
        req.signal?.throwIfAborted();
        opts.onTelemetry?.({ tier, provider: result.provider, model: result.model, toolName,
          durationMs: performance.now() - attempt, status: 'completed' });
        return { tier, provider: result.provider, model: result.model, text: result.text, durationMs: performance.now() - start };
      } catch (error) {
        opts.onTelemetry?.({ tier, provider, model: model ?? null, toolName, durationMs: performance.now() - attempt, status: 'failed' });
        throw error;
      }
    };
    if (tier === 'vlm') {
      request.images = req.images?.map(({ dataUrl }) => ({ dataUrl, detail: 'high' }));
      request.jsonSchema = { ...(req.jsonSchema ?? defaultSchema), strict: true };
      return run('openai', req.model ?? config.openai.vlmModel);
    }
    if (config.defaultModelProvider !== 'auto') {
      const explicitModel = config.defaultModelProvider === 'antigravity'
        ? (req.model ?? config.antigravity.models[depth])
        : req.model;
      return run(config.defaultModelProvider, explicitModel);
    }
    if (resolveAntigravityBinary(config.antigravity.binary)) {
      try { return await run('antigravity', req.model ?? config.antigravity.models[depth]); }
      catch (error) { req.signal?.throwIfAborted(); }
    }
    return run(await fallbackProvider()); // The fallback uses its own configured model.
  }

  function dispatch<K extends keyof A & keyof O & string>(toolName: K, ctx: C, input: unknown): Promise<O[K]>;
  function dispatch(toolName: string, ctx: C, input: unknown): Promise<unknown>;
  async function dispatch(toolName: string, ctx: C, input: unknown): Promise<unknown> {
    const start = performance.now();
    const tool = Object.hasOwn(opts.tools, toolName) ? opts.tools[toolName] : undefined;
    let status: TierTelemetry['status'] = 'rejected';
    try {
      if (!tool) throw new Error('Unregistered tool');
      const args = tool.args.parse(input);
      if (await tool.authorize(ctx, args) !== true) throw new Error('Unauthorized tool call');
      status = 'failed';
      const run = async () => tool.execute(ctx, args, request => {
        if (tool.tier === 'realtime') throw new Error('Quick tools cannot run a tier model');
        return runTierModel(tool.tier, request, toolName);
      });
      const result = opts.jobs && tool.tier !== 'realtime'
        ? await opts.jobs.run({ toolName, tier: tool.tier }, run)
        : await run();
      const checked = outputs[toolName].output.parse(result);
      status = 'completed';
      return checked;
    } finally {
      opts.onTelemetry?.({ tier: tool?.tier ?? 'unknown', provider: 'host', model: null, toolName, status,
        durationMs: performance.now() - start });
    }
  }

  return { dispatch, runTierModel };
}
