import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, it, expect, beforeEach } from 'vitest';
import type { TemplateAst } from '@/View/Compilers/Ast';
import { TemplateCompiler } from '@/View/Compilers/TemplateCompiler';
import { CompilerEngine } from '@/View/Engines/CompilerEngine';

/**
 * Golden-file coverage for the Blade directive surface: every supported
 * directive's compiled AST is pinned in tests/View/__fixtures__
 * /directive-golden.json (regenerate with scripts/gen-blade-golden.ts),
 * and each family gets nested / unterminated / escaped behavior checks.
 */

interface GoldenEntry {
  source: string;
  ast: TemplateAst;
}

const golden: Record<string, GoldenEntry> = JSON.parse(
  readFileSync(join(__dirname, '__fixtures__/directive-golden.json'), 'utf8')
);

describe('TemplateCompiler golden ASTs', () => {
  const compiler = new TemplateCompiler();

  for (const [name, entry] of Object.entries(golden)) {
    it(`compiles ${name} to the golden tree`, () => {
      expect(compiler.compile(entry.source)).toEqual(entry.ast);
    });
  }

  it('produces JSON-round-trippable trees for every golden source', () => {
    for (const entry of Object.values(golden)) {
      const ast = compiler.compile(entry.source);
      expect(JSON.parse(JSON.stringify(ast))).toEqual(ast);
    }
  });
});

describe('conditional directive runtime: @auth / @guest', () => {
  let engine: CompilerEngine;

  beforeEach(() => {
    engine = new CompilerEngine();
  });

  it('renders the body only when the resolver reports a user', async () => {
    engine.setAuthResolver((guard) => guard === 'api');
    expect(await engine.renderString("@auth('api')API@endauth")).toBe('API');
    expect(await engine.renderString("@auth('web')W@else G@endauth")).toBe(' G');
    expect(await engine.renderString('@guest G@endguest')).toBe(' G');
  });

  it('supports @elseauth / @elseguest arms as elseif chains', async () => {
    engine.setAuthResolver((guard) => guard === 'web');
    const tpl = "@auth('api')A@elseauth('web')W@elseguest X@endauth";
    expect(await engine.renderString(tpl)).toBe('W');
  });

  it('treats an unbound auth service as no user', async () => {
    expect(await engine.renderString('@auth A@else G@endauth')).toBe(' G');
  });

  it('nests with @if blocks and closes on @endif (Blade if-chains)', async () => {
    engine.setAuthResolver(() => true);
    expect(await engine.renderString('@auth@if(a)X@else Y@endif@endauth', { a: false })).toBe(' Y');
    expect(await engine.renderString('@auth Z@endif')).toBe(' Z');
  });
});

describe('authorization blocks: @can / @cannot / @canany', () => {
  let engine: CompilerEngine;

  beforeEach(() => {
    engine = new CompilerEngine();
  });

  it('evaluates the ability plus extra arguments in scope', async () => {
    const seen: Array<[string, string[], unknown[]]> = [];
    engine.setGateResolver(async (mode, abilities, args) => {
      seen.push([mode, abilities, args]);
      return abilities[0] === 'update' || abilities[0] === 'view';
    });

    const out = await engine.renderString(
      "@can('update', $post)can-do@elsecannot('view')cannot-view@else nope@endcan",
      { post: { id: 7 } }
    );
    expect(out).toBe('can-do');
    expect(seen[0]).toEqual(['can', ['update'], [{ id: 7 }]]);

    const second = await engine.renderString("@can('delete', $post)X@elsecan('view')Y@else N@endcan", { post: 1 });
    expect(second).toBe('Y');
    expect(seen[2]).toEqual(['can', ['view'], []]);
  });

  it('@cannot negates and @canany passes the full ability list', async () => {
    engine.setGateResolver(async (mode, abilities) => {
      const allowed = abilities.includes('publish');
      return mode === 'cannot' ? !allowed : allowed;
    });
    expect(await engine.renderString("@cannot('publish')no@else yes@endcannot")).toBe(' yes');
    expect(await engine.renderString("@canany(['view', 'publish'])ok@elsecanany(['view'])no@else none@endcanany")).toBe(
      'ok'
    );
  });

  it('denies everything when no gate is bound', async () => {
    expect(await engine.renderString("@can('x')Y@else N@endcan")).toBe(' N');
  });

  it('requires parenthesized abilities', async () => {
    const compiler = new TemplateCompiler();
    expect(() => compiler.compile('@can')).toThrow(/@can requires parenthesized arguments on line 1/);
  });
});

describe('@env / @production', () => {
  let engine: CompilerEngine;

  beforeEach(() => {
    engine = new CompilerEngine();
    engine.setEnvironmentResolver((names) => names.includes('production'));
  });

  it('matches any listed environment', async () => {
    expect(await engine.renderString("@env('production')P@else S@endenv")).toBe('P');
    expect(await engine.renderString("@env('local')P@else S@endenv")).toBe(' S');
  });

  it('@production is @env scoped to production', async () => {
    expect(await engine.renderString('@production live @endproduction')).toBe(' live ');
    expect(await engine.renderString('@production live @else staging@endproduction')).toBe(' live ');
  });

  it('resolves environment names from the scope', async () => {
    engine.setEnvironmentResolver((names) => names.includes('staging'));
    expect(await engine.renderString('@env($target)hit@else miss@endenv', { target: 'staging' })).toBe('hit');
  });
});

describe('@session / @context blocks', () => {
  let engine: CompilerEngine;

  beforeEach(() => {
    engine = new CompilerEngine();
    engine.setSessionResolver(() => ({ status: 'Saved!', zero: 0 }));
    engine.setContextResolver((key, fallback) => (key === 'request.id' ? '41' : fallback));
  });

  it('binds $value inside the block when the key is present', async () => {
    expect(await engine.renderString("@session('status')<b>{{ $value }}</b>@endsession")).toBe('<b>Saved!</b>');
    expect(await engine.renderString("@context('request.id'){{$value}}@endcontext")).toBe('41');
  });

  it('renders the @else arm on a miss', async () => {
    expect(await engine.renderString("@session('missing')Y@else N@endsession")).toBe(' N');
    expect(await engine.renderString('@context("nope")Y@else N@endcontext')).toBe(' N');
  });

  it('treats a zero-ish stored value as present', async () => {
    expect(await engine.renderString("@session('zero')[{{ $value }}]@endsession")).toBe('[0]');
  });

  it('renders nothing without a bound session', async () => {
    const bare = new CompilerEngine();
    expect(await bare.renderString("@session('status')X@else Y@endsession")).toBe(' Y');
  });
});

describe('@fragment', () => {
  it('captures and echoes its contents, registerable by name', async () => {
    const engine = new CompilerEngine();
    expect(await engine.renderString("@fragment('a')A@endfragment-@fragment('b')B@endfragment")).toBe('A-B');
  });

  it('accepts extra data for the fragment scope', async () => {
    const engine = new CompilerEngine();
    const out = await engine.renderString("@fragment('sum', ['n' => 2]){{ $n * 10 }}@endfragment", {});
    expect(out).toBe('20');
  });

  it('supports nesting inside loops and other blocks', async () => {
    const engine = new CompilerEngine();
    const out = await engine.renderString('@foreach(items as i)@fragment("row")I{{ i }}@endfragment@endforeach', {
      items: [1, 2],
    });
    // Fragments capture (last definition wins) and echo inline, like Blade.
    expect(out).toBe('I1I2');
  });
});

describe('@use', () => {
  it('binds registered classes under their short name', async () => {
    const engine = new CompilerEngine();
    engine.registerViewUse('App.Ensembles.Post', { tagline: 'posts' });
    expect(await engine.renderString("@use('App.Ensembles.Post'){{ Post.tagline }}")).toBe('posts');
  });

  it('honors an explicit alias and array imports', async () => {
    const engine = new CompilerEngine();
    engine.registerViewUse('App.Support.Str', { upper: (v: string) => v.toUpperCase() });
    engine.registerViewUse('App.Ensembles.User', 'user-model');
    expect(
      await engine.renderString(
        "@use(['App.Support.Str', 'App.Ensembles.User' => 'Account']){{ Str.upper('x') }}{{ Account }}"
      )
    ).toBe('Xuser-model');
  });

  it('falls back to the container and leaves unknown names unset', async () => {
    const engine = new CompilerEngine();
    engine.setContainer({
      make: <T>(abstract: unknown): T =>
        abstract === 'App.Services.Clock' ? ({ now: () => 'noon' } as unknown as T) : (undefined as unknown as T),
    });
    const out = await engine.renderString(
      "@use('App.Services.Clock'){{ Clock.now() }}@use('App.Missing'){{ Missing ?? 'gone' }}"
    );
    expect(out).toBe('noongone');
  });
});

describe('@aware', () => {
  it('falls back to defaults outside components', async () => {
    const engine = new CompilerEngine();
    expect(await engine.renderString("@aware(['tone' => 'warm']){{ $tone }}")).toBe('warm');
    expect(await engine.renderString("@aware(['nothing']){{ $nothing ?? 'x' }}")).toBe('x');
  });
});

describe('@js / @json escaping', () => {
  const engine = new CompilerEngine();

  it('hex-escapes HTML-significant characters like Blade', async () => {
    expect(await engine.renderString('@js(\'<a href="x?y=1&z=2">&</a>\')')).toBe(
      '"\\u003Ca href=\\u0022x?y=1\\u0026z=2\\u0022\\u003E\\u0026\\u003C/a\\u003E"'
    );
    expect(await engine.renderString("@json(['quote' => 'it\\'s'])")).toBe('{"quote":"it\\u0027s"}');
  });

  it('serializes Maps as objects (PHP associative arrays)', async () => {
    const out = await engine.renderString('@json(data)', { data: new Map([['a', 1]]) });
    expect(out).toBe('{"a":1}');
  });
});

describe('inline @php and named @once', () => {
  const engine = new CompilerEngine();

  it('@php(expr) runs a single statement without a closer', async () => {
    expect(await engine.renderString('@php($a = 2){{ $a * 2 }}')).toBe('4');
  });

  it('@once with an explicit id dedupes across the render', async () => {
    const out = await engine.renderString('@foreach(items as i)@once("hdr")H@endonce{{ i }}@endforeach', {
      items: ['a', 'b'],
    });
    expect(out).toBe('Hab');
  });
});

describe('@hasSection / @sectionMissing content semantics', () => {
  const engine = new CompilerEngine();

  it('sections holding only whitespace count as missing (Blade trims)', async () => {
    const out = await engine.renderString("@section('a')   @endsection@hasSection('a')Y@else N@endif");
    expect(out).toBe(' N');
  });
});

describe('escaped directives', () => {
  const engine = new CompilerEngine();

  it('renders \\@directive and @@directive as literal text', async () => {
    expect(await engine.renderString('\\@auth(x)')).toBe('@auth(x)');
    expect(await engine.renderString('@@can')).toBe('@can');
    expect(await engine.renderString('@{{ name }}')).toBe('{{ name }}');
  });

  it('escapes inside component tags too', async () => {
    engine.registerComponent('card', '<div>{{ $slot }}</div>');
    const out = await engine.renderString('<x-card>\\@if(1) @@endif</x-card>');
    expect(out).toBe('<div>@if(1) @endif</div>');
  });
});

describe('unterminated / misplaced directives report lines', () => {
  const compiler = new TemplateCompiler();

  const cases: Array<[string, RegExp | 'literal']> = [
    ['@if(x)\nbody', /Unclosed @if on line 1: missing @endif/],
    ['ok\n@auth\nx', /Unclosed @auth on line 2: missing @endauth/],
    ['ok\nok\n@can("a")x', /Unclosed @can on line 3: missing @endcan/],
    ['@guest\nA', /Unclosed @guest on line 1: missing @endguest/],
    ['@env("x")A', /Unclosed @env on line 1: missing @endenv/],
    ['@session("k")A', /Unclosed @session on line 1: missing @endsession/],
    ['a\n@context("k")A', /Unclosed @context on line 2: missing @endcontext/],
    ['@fragment("f")A', /Unclosed @fragment on line 1: missing @endfragment/],
    ['@once\nA', /Unclosed @once on line 1: missing @endonce/],
    ['@verbatim A', /Unclosed @verbatim on line 1: missing @endverbatim/],
    ['@php A', /Unclosed @php on line 1: missing @endphp/],
    ['a\nb\n@else', 'literal'],
    ['@endif later', 'literal'],
    ['@if(a)\n<x-alert>no close</x-card>\n@endif', /Mismatched component tags: <\/x-card> on line 2/],
    ['<x-alert>@if(a)X</x-alert>', /Unclosed @if block on line 1/],
    ['@if(a)\n<x-alert>body', /Unclosed <x-alert> component tag on line 2/],
    ['<x-card><x-slot name="a">oops', /Unclosed <x-slot> tag on line 1/],
  ];

  for (const [source, pattern] of cases) {
    it(`reports ${JSON.stringify(source.slice(0, 24))}`, () => {
      if (pattern === 'literal') {
        // Stray closers stay literal text, exactly like Blade does.
        const ast = compiler.compile(source);
        expect(ast.every((node) => node.type === 'text')).toBe(true);
        expect(ast.map((node) => (node.type === 'text' ? node.value : '')).join('')).toBe(source);
        return;
      }
      expect(() => compiler.compile(source)).toThrow(pattern);
    });
  }
});
