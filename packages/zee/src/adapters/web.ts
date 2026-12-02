import type { ListenOptions, RuntimeAdapter, ZeeAppLike, ZeeServer } from './types.ts';

export class WebStandardAdapter implements RuntimeAdapter {
  readonly name = 'web' as const;

  async serve(_app: ZeeAppLike, _options: ListenOptions): Promise<ZeeServer> {
    throw new Error(
      'WebStandardAdapter does not support app.listen(). Export app.fetch for Web Standard / WinterCG runtimes, or use BunAdapter / NodeAdapter.'
    );
  }
}

export function webStandardAdapter(): RuntimeAdapter {
  return new WebStandardAdapter();
}

export default webStandardAdapter;

export * from './cloudflare.ts';
export * from './deno.ts';
export * from './lambda.ts';
export * from './vercel.ts';
