import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { ViewFactory } from '@/View/ViewFactory';
import { Application } from '@/Foundation/Application';
import { AnonymousComponent } from '@/View/AnonymousComponent';
import { Component } from '@/View/Component';
import { ComponentAttributeBag } from '@/View/ComponentAttributeBag';
import { HtmlString } from '@/View/Engines/CompilerEngine';
import { ViewServiceProvider } from '@/View/ViewServiceProvider';
import { createViewSetup, type ViewTestSetup } from './support';

/**
 * Blade component rendering: <x-...> tags, class + anonymous components,
 * slots, the attributes bag, dynamic/namespaced/inline components and the
 * end-to-end view pipeline.
 */

describe('ComponentAttributeBag', () => {
  it('renders attributes the way Blade does', () => {
    const bag = new ComponentAttributeBag({ id: 'a1', disabled: true, hidden: false, 'x-data': true });
    expect(bag.toHtml()).toBe('id="a1" disabled="disabled" x-data=""');
  });

  it('stringifies arrays and escapes inner quotes', () => {
    const bag = new ComponentAttributeBag({ class: ['a', 'b'], title: 'say "hi"' });
    expect(bag.toHtml()).toBe('class="a b" title="say \\"hi\\""');
  });

  it('get/has/only/except filter the bag', () => {
    const bag = new ComponentAttributeBag({ a: 1, b: 2, c: 3 });
    expect(bag.get('a')).toBe(1);
    expect(bag.get('z', 'fallback')).toBe('fallback');
    expect(bag.has('b')).toBe(true);
    expect(bag.hasAny(['q', 'c'])).toBe(true);
    expect(Object.keys(bag.only(['a', 'b']).getAttributes())).toEqual(['a', 'b']);
    expect(Object.keys(bag.except(['b']).getAttributes())).toEqual(['a', 'c']);
  });

  it('merge keeps own values, combines classes defaults-first', () => {
    const bag = new ComponentAttributeBag({ class: 'mb-4 custom', id: 'x' });
    const merged = bag.merge({ class: 'alert alert-info', id: 'ignored' });
    expect(merged.toHtml()).toBe('class="alert alert-info mb-4 custom" id="x"');
  });

  it('merge dedupes shared class tokens', () => {
    const bag = new ComponentAttributeBag({ class: 'btn extra' });
    expect(bag.merge({ class: 'btn btn-primary' }).get('class')).toBe('btn btn-primary extra');
  });

  it('class() and style() fold conditional lists', () => {
    const bag = new ComponentAttributeBag({ class: 'own' });
    expect(bag.class(['base', { active: true, hidden: false }]).get('class')).toBe('base active own');
    expect(bag.style({ color: 'red' }).get('style')).toBe('color: red');
  });

  it('accepts PHP-style Maps from the expression sandbox', () => {
    const bag = new ComponentAttributeBag();
    const merged = bag.merge(
      new Map<string, unknown>([
        ['class', 'x'],
        ['data-a', 'b'],
      ])
    );
    expect(merged.toHtml()).toBe('class="x" data-a="b"');
  });

  it('isEmpty / extractPropNames behave like Laravel', () => {
    expect(new ComponentAttributeBag({}).isEmpty()).toBe(true);
    expect(ComponentAttributeBag.extractPropNames(['userName', 'tone'])).toEqual([
      'userName',
      'user-name',
      'tone',
      'tone',
    ]);
    expect(ComponentAttributeBag.extractPropNames({ tone: 'warm' })).toEqual(['tone', 'tone']);
  });

  it('a nested attributes bag merges as defaults (spread support)', () => {
    const parent = new ComponentAttributeBag({ class: 'p', form: 'f' });
    const bag = new ComponentAttributeBag({ class: 'own', attributes: parent });
    expect(bag.get('class')).toBe('p own');
    expect(bag.get('form')).toBe('f');
  });
});

describe('<x-...> anonymous components', () => {
  let setup: ViewTestSetup;
  let render: (name: string, data?: Record<string, unknown>) => Promise<string>;

  beforeEach(() => {
    setup = createViewSetup();
    render = (name, data = {}) => setup.factory.make(name, data).render();

    setup.put(
      'components/alert',
      "@props(['type' => 'info'])<div {{ $attributes->merge(['class' => 'alert-' + $type]) }}>{{ $slot }}</div>"
    );
    setup.put('components/ui/button', '<button {{ $attributes }}>{{ $label ?? "button" }}</button>');
    setup.put('components/panel/index', '<section>panel-index {{ $slot }}</section>');
    setup.put('page', 'x');
  });

  afterEach(() => setup.cleanup());

  it('renders anonymous components from the components/ directory', async () => {
    setup.put('page', '<x-alert>Boom</x-alert>');
    expect(await render('page')).toBe('<div class="alert-info">Boom</div>');
  });

  it('props fill from attributes and leave the bag', async () => {
    setup.put('page', '<x-alert type="error" id="a1">Bang &amp; co</x-alert>');
    expect(await render('page')).toBe('<div class="alert-error" id="a1">Bang &amp; co</div>');
  });

  it('supports self-closing tags, kebab attributes and bound values', async () => {
    setup.put('page', '<x-ui.button label="Go" :aria-label="$help" data-testid="submit" />');
    expect(await render('page', { help: 'Send it' })).toBe(
      '<button label="Go" aria-label="Send it" data-testid="submit">Go</button>'
    );
  });

  it('renders the index file for directory components', async () => {
    setup.put('page', '<x-panel>inside</x-panel>');
    expect(await render('page')).toBe('<section>panel-index inside</section>');
  });

  it('sanitizes bound values into the bag but keeps raw values in variables', async () => {
    setup.put('components/plain', '<p {{ $attributes }}>[{{ $note }}]</p>');
    setup.put('page', '<x-plain :note="$html">x</x-plain>');
    const out = await render('page', { html: '<script>' });
    // Laravel escapes bound attribute values entering $attributes; the echo
    // escapes again, while the component variable keeps the raw string.
    expect(out).toBe('<p note="&lt;script&gt;">[&lt;script&gt;]</p>');
  });

  it('interpolates {{ }} inside static attribute values', async () => {
    setup.put('components/plain', '<p {{ $attributes }}>{{ $slot }}</p>');
    setup.put('page', '<x-plain title="Hi {{ user.name }}!">x</x-plain>');
    expect(await render('page', { user: { name: 'Ada' } })).toBe('<p title="Hi Ada!">x</p>');
  });

  it('keeps @event and escaped ::colon attributes verbatim', async () => {
    setup.put('components/plain', '<p {{ $attributes }}>{{ $slot }}</p>');
    setup.put('page', '<x-plain @click="handle()" ::data-x="1">x</x-plain>');
    expect(await render('page')).toBe('<p @click="handle()" :data-x="1">x</p>');
  });

  it('bare attributes render as boolean-presenced attributes', async () => {
    setup.put('components/plain', '<p {{ $attributes }}>{{ $slot }}</p>');
    setup.put('page', '<x-plain disabled>x</x-plain>');
    expect(await render('page')).toBe('<p disabled="disabled">x</p>');
  });

  it('drops the reserved key attribute', async () => {
    setup.put('components/plain', '<p {{ $attributes }}>{{ $slot }}</p>');
    setup.put('page', '<x-plain key="k1" id="keep">x</x-plain>');
    expect(await render('page')).toBe('<p id="keep">x</p>');
  });

  it('handles nested components and components inside blocks', async () => {
    setup.put('components/wrap', '<w>{{ $slot }}</w>');
    setup.put('page', '@if($show)<x-wrap><x-alert type="warn">deep</x-alert></x-wrap>@endif');
    expect(await render('page', { show: true })).toBe('<w><div class="alert-warn">deep</div></w>');
  });

  it('trims the default slot like Blade captures it', async () => {
    setup.put('page', '<x-alert>\n  spaced\n</x-alert>');
    expect(await render('page')).toBe('<div class="alert-info">spaced</div>');
  });
});

describe('component slots', () => {
  let setup: ViewTestSetup;

  beforeEach(() => {
    setup = createViewSetup();
    setup.put(
      'components/card',
      '<section><header>{{ $header }}</header><div>{{ $slot }}</div><footer>{{ $footer }}</footer>{{ $attributes }}</section>'
    );
  });

  afterEach(() => setup.cleanup());

  const render = (name: string, data: Record<string, unknown> = {}) => setup.factory.make(name, data).render();

  it('supports named slots via <x-slot name="..."> and the :slot shorthand', async () => {
    setup.put('page', '<x-card><x-slot name="header">T</x-slot>Body<x-slot:footer>End</x-slot></x-card>');
    expect(await render('page')).toBe('<section><header>T</header><div>Body</div><footer>End</footer></section>');
  });

  it('camel-cases shorthand slot names', async () => {
    setup.put('components/actions', '{{ $actionsSidebar }}');
    setup.put('page', '<x-actions><x-slot:actions-sidebar>AS</x-slot></x-actions>');
    expect(await render('page')).toBe('AS');
  });

  it('renders slot content in the parent scope without leaking component data', async () => {
    setup.put(
      'components/leaker',
      "@props(['secret' => 'hidden'])<div>{{ $slot }}|own:{{ $secret }}|attrs:{{ $attributes->get('data-keep') ?? 'none' }}</div>"
    );
    setup.put(
      'page',
      '<x-leaker secret="s3cret" data-keep="1">{{ $secret ?? "no-secret" }}|{{ $attributes ?? "no-parent-attrs" }}</x-leaker>'
    );
    expect(await render('page')).toBe('<div>no-secret|no-parent-attrs|own:s3cret|attrs:1</div>');
  });

  it('slot bodies may embed components and control flow of their own', async () => {
    setup.put('components/row', '<tr>{{ $slot }}</tr>');
    setup.put('components/table', '<table><thead>{{ $head }}</thead><tbody>{{ $slot }}</tbody></table>');
    setup.put(
      'page',
      '<x-table><x-slot name="head"><x-row>H</x-row></x-slot>@foreach(items as i)<x-row>{{ i }}</x-row>@endforeach</x-table>'
    );
    expect(await render('page', { items: ['a', 'b'] })).toBe(
      '<table><thead><tr>H</tr></thead><tbody><tr>a</tr><tr>b</tr></tbody></table>'
    );
  });
});

describe('class components', () => {
  let setup: ViewTestSetup;

  class Badge extends Component {
    public kind: string;
    public scale: number;

    constructor(kind: string = 'gray', scale: number = 1) {
      super();
      this.kind = kind;
      this.scale = scale;
    }

    render(): string {
      return '<span class="badge-{{ $kind }}" style="font-size: {{ $scale }}em">{{ $slot }} / {{ $label() }}</span>';
    }

    label(): string {
      return 'lbl-' + this.kind;
    }
  }

  class Ghost extends Component {
    render(): string {
      return 'never rendered';
    }
    shouldRender(): boolean {
      return false;
    }
  }

  class ViewNameComponent extends Component {
    public total: number;
    constructor(total: number = 0) {
      super();
      this.total = total;
    }
    render(): string {
      return 'stats.total';
    }
  }

  class Rich extends Component {
    render(): HtmlString {
      return new HtmlString('<b>rich</b>');
    }
  }

  beforeEach(() => {
    setup = createViewSetup();
    setup.factory.component('badge', Badge);
    setup.factory.component('ghost', Ghost);
    setup.factory.component('stats', ViewNameComponent);
    setup.factory.component('rich', Rich);
    setup.put('stats.total', 'sum={{ $total }}');
  });

  afterEach(() => setup.cleanup());

  const render = (name: string, data: Record<string, unknown> = {}) => setup.factory.make(name, data).render();

  it('binds matching attributes to constructor parameters', async () => {
    setup.put('page', '<x-badge kind="red" :scale="1.5">7</x-badge>');
    expect(await render('page')).toBe('<span class="badge-red" style="font-size: 1.5em">7 / lbl-red</span>');
  });

  it('leaves non-prop attributes in the $attributes bag', async () => {
    class Show extends Component {
      render(): string {
        return '<i {{ $attributes }}>{{ $name ?? "" }}</i>';
      }
    }
    setup.factory.component('show', Show);
    setup.put('page2', '<x-show name="inner" class="c1" :count="$n">s</x-show>');
    expect(await render('page2', { n: 3 })).toBe('<i name="inner" class="c1" count="3"></i>');
  });

  it('binds props raw, excludes them from $attributes like ignoredParameterNames()', async () => {
    class Echo extends Component {
      public title: string;
      constructor(title: string = '') {
        super();
        this.title = title;
      }
      render(): string {
        return '<h1>{!! $title !!}|{{ $attributes }}</h1>';
      }
    }
    setup.factory.component('echo', Echo);
    setup.put('page', '<x-echo :title="$raw" extra="x" />');
    const out = await render('page', { raw: '<b>bold</b>' });
    // `title` enters the constructor raw; it leaves the bag because Blade
    // excepts constructor parameter names from $attributes.
    expect(out).toBe('<h1><b>bold</b>|extra="x"</h1>');
  });

  it('honors shouldRender() === false', async () => {
    setup.put('page', 'before<x-ghost />after');
    expect(await render('page')).toBe('beforeafter');
  });

  it('renders a view name returned by render()', async () => {
    setup.put('page', '<x-stats :total="41" />');
    expect(await render('page', { n: 1 })).toBe('sum=41');
  });

  it('renders HtmlString results without escaping', async () => {
    setup.put('page', '<x-rich />');
    expect(await render('page')).toBe('<b>rich</b>');
  });

  it('exposes public fields and method closures through data()', () => {
    const badge = new Badge('blue', 2);
    const data = badge.data();
    expect(data.kind).toBe('blue');
    expect(data.scale).toBe(2);
    expect(typeof data.label).toBe('function');
    expect((data.label as () => string)()).toBe('lbl-blue');
    expect(data.componentName).toBeUndefined();
    expect(data.attributes).toBeUndefined();
  });

  it('resolves unbound constructor parameters through the container', async () => {
    class Clock extends Component {
      public registry: unknown;
      constructor(registry: unknown) {
        super();
        this.registry = registry;
      }
      render(): string {
        return '<c>{{ registry }}</c>';
      }
    }

    const calls: unknown[] = [];
    setup.engine.setContainer({
      make: <T>(abstract: unknown, params: Record<string, unknown> = {}): T => {
        calls.push(params);
        const ctor = abstract as new (r: unknown) => unknown;
        return new ctor('from-container') as T;
      },
    });
    setup.factory.component('clock', Clock);
    setup.put('page', '<x-clock />');
    // No attribute supplies `registry`, so Component::resolve falls back to
    // the container - which injects the service.
    expect(await render('page')).toBe('<c>from-container</c>');
    // The tag supplied no attributes; the container received an empty
    // override set, proving the make(ctor, params) fallback was used.
    expect(calls).toEqual([{}]);
  });

  it('accepts pre-built AnonymousComponent instances as aliases', async () => {
    setup.factory.component('anon', new AnonymousComponent('components/plain', { note: 'hello' }));
    setup.put('components/plain', '<p>{{ $note }}|{{ $slot }}</p>');
    setup.put('page', '<x-anon>slot</x-anon>');
    expect(await render('page')).toBe('<p>hello|slot</p>');
  });
});

describe('dynamic, namespaced, inline and aliased components', () => {
  let setup: ViewTestSetup;
  const render = (name: string, data: Record<string, unknown> = {}) => setup.factory.make(name, data).render();

  beforeEach(() => {
    setup = createViewSetup();
    setup.put('components/alert', '<div class="alert">{{ $slot }}</div>');
    setup.put('components/ui/button', '<button>{{ $label ?? "b" }}</button>');
  });

  afterEach(() => setup.cleanup());

  it('resolves <x-dynamic-component> by the evaluated name', async () => {
    setup.put('page', '<x-dynamic-component component="alert">dyn</x-dynamic-component>');
    expect(await render('page')).toBe('<div class="alert">dyn</div>');

    setup.put('page2', '<x-dynamic-component :component="$which">bound</x-dynamic-component>');
    expect(await render('page2', { which: 'alert' })).toBe('<div class="alert">bound</div>');
  });

  it('rejects traversal-prone and ambiguous dynamic names', async () => {
    setup.put('page', '<x-dynamic-component :component="$which">x</x-dynamic-component>');
    await expect(render('page', { which: '../components/alert' })).rejects.toThrow(/Invalid component name/);
    await expect(render('page', { which: 'a..b' })).rejects.toThrow(/Invalid component name/);
    await expect(render('page', { which: '' })).rejects.toThrow(/Invalid component name/);
  });

  it('requires a component attribute on the dynamic tag', async () => {
    setup.put('page', '<x-dynamic-component>x</x-dynamic-component>');
    await expect(render('page')).rejects.toThrow(/requires a component attribute/);
  });

  it('resolves <x-ns::name> through registered component namespaces', async () => {
    const pkgDir = join(dirname(setup.viewsDir), 'pkg-components');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'banner.html'), '<p>pkg-banner {{ $slot }} {{ $attributes }}</p>');
    setup.factory.componentNamespace('shop', pkgDir);

    setup.put('page', '<x-shop::banner id="b1">hi</x-shop::banner>');
    expect(await render('page')).toBe('<p>pkg-banner hi id="b1"</p>');
  });

  it('resolves <x-ns::name> through view namespaces (package views)', async () => {
    const hints = join(dirname(setup.viewsDir), 'vendor-views');
    mkdirSync(join(hints, 'components'), { recursive: true });
    writeFileSync(join(hints, 'components', 'notice.html'), '<em>notice {{ $slot }}</em>');
    setup.factory.addNamespace('billing', hints);

    setup.put('page', '<x-billing::notice>careful</x-billing::notice>');
    expect(await render('page')).toBe('<em>notice careful</em>');
  });

  it('searches extra anonymous component paths', async () => {
    const extra = join(dirname(setup.viewsDir), 'extra-components');
    mkdirSync(extra, { recursive: true });
    writeFileSync(join(extra, 'chip.html'), '<span>chip:{{ $label }}</span>');
    setup.factory.anonymousComponentPath(extra);

    setup.put('page', '<x-chip label="new" />');
    expect(await render('page')).toBe('<span>chip:new</span>');
  });

  it('registers inline components from markup strings', async () => {
    setup.factory.component('note', '<aside class="note">{{ strtoupper($slot) }}</aside>');
    setup.put('page', '<x-note>text</x-note>');
    expect(await render('page')).toBe('<aside class="note">TEXT</aside>');
  });

  it('registers aliases to plain view names in bulk', async () => {
    setup.factory.components({ alert2: 'components.alert' });
    setup.put('page', '<x-alert2>aliased</x-alert2>');
    expect(await render('page')).toBe('<div class="alert">aliased</div>');
  });

  it('spreads the parent attributes with {{ $attributes }}', async () => {
    setup.put('components/outer', '<div><x-inner {{ $attributes }} data-outer="1">{{ $slot }}</x-inner></div>');
    setup.put('components/inner', '<i {{ $attributes }}>{{ $slot }}</i>');
    setup.put('page', '<x-outer id="spread" class="a">go</x-outer>');
    expect(await render('page')).toBe('<div><i id="spread" class="a" data-outer="1">go</i></div>');
  });

  it('shares parent component data with @aware', async () => {
    setup.put(
      'components/nav',
      "@props(['direction' => 'ltr'])<nav dir=\"{{ $direction }}\"><x-nav-link>l1</x-nav-link></nav>"
    );
    setup.put(
      'components/nav-link',
      '@aware(["direction"])<a href="/{{ $direction }}">link:{{ $direction }}|{{ $slot }}</a>'
    );
    setup.put('page', '<x-nav direction="rtl" />');
    expect(await render('page')).toBe('<nav dir="rtl"><a href="/rtl">link:rtl|l1</a></nav>');
  });

  it('reports unknown components with the tag line number', async () => {
    setup.put('page', 'line one\nline two\n<x-missing />');
    await expect(render('page')).rejects.toThrow(
      /Unable to locate a class or view for component \[missing\] on line 3/
    );
  });
});

describe('end-to-end view rendering with components', () => {
  let setup: ViewTestSetup;

  beforeEach(() => {
    setup = createViewSetup();
    setup.engine.setAuthResolver((guard) => guard === 'web');
    setup.engine.setEnvironmentResolver((names) => names.includes('local'));
  });

  afterEach(() => setup.cleanup());

  const render = (name: string, data: Record<string, unknown> = {}) => setup.factory.make(name, data).render();

  it('composes layout sections, components, stacks and blocks', async () => {
    setup.put(
      'layouts/app',
      '<html><head>@stack("scripts")</head><body>@yield("content")@hasSection("footer")<hr>@yield("footer")@endif</body></html>'
    );
    setup.put(
      'components/user-card',
      "@props(['user'])<article><b>{{ $user['name'] }}</b>@auth('web')<span>member</span>@endauth {{ $attributes }}</article>"
    );
    setup.put(
      'pages/profile',
      [
        "@extends('layouts.app')",
        "@section('content')",
        '<x-user-card :user="$person" role="admin" />',
        "@env('local')<script>debug()</script>@endenv",
        "@push('scripts')<script>app.js</script>@endpush",
        '@endsection',
        "@section('footer')<small>&copy; orchestr</small>@endsection",
      ].join('')
    );

    const html = await render('pages/profile', { person: { name: 'Ada' } });
    expect(html).toBe(
      '<html><head><script>app.js</script></head><body><article><b>Ada</b><span>member</span> role="admin"</article><script>debug()</script><hr><small>&copy; orchestr</small></body></html>'
    );
  });

  it('exposes @fragment contents to View::fragment after a full render', async () => {
    setup.put('pages/cart', 'Header @fragment("cart-lines")<ul><li>x</li></ul>@endfragment Footer');
    const view = setup.factory.make('pages/cart');
    const lines = await view.fragment('cart-lines');
    expect(lines).toBe('<ul><li>x</li></ul>');

    const all = await view.fragments();
    expect(Object.keys(all)).toEqual(['cart-lines']);
  });

  it('keeps escaping rules inside components', async () => {
    setup.put('components/echo', '<p>{{ $slot }}|{!! $slot !!}</p>');
    setup.put('page', '<x-echo>&amp;</x-echo>');
    expect(await render('page')).toBe('<p>&amp;|&amp;</p>');
  });

  it('parses operators inside quoted attribute values and blocks in bodies', async () => {
    setup.put('components/echo', '<p>{{ $gate ? "open" : "shut" }}|{{ $slot }}</p>');
    setup.put('page', '<x-echo :gate="$n > 2">{{ n }}</x-echo>');
    expect(await render('page', { n: 3 })).toBe('<p>open|3</p>');
  });
});

describe('components through the ViewServiceProvider (container wiring)', () => {
  const base = join(tmpdir(), `orchestr-view-provider-${process.pid}-${Date.now()}`);

  class Panel extends Component {
    public tone: string;
    constructor(tone: string = 'neutral') {
      super();
      this.tone = tone;
    }
    render(): string {
      return '<div class="panel-{{ $tone }}" {{ $attributes }}>{{ $slot }}</div>';
    }
  }

  beforeEach(() => {
    rmSync(base, { recursive: true, force: true });
    mkdirSync(join(base, 'resources/views/components'), { recursive: true });
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('registers, resolves and renders through the app container', async () => {
    const app = new Application(base);
    app.register(new ViewServiceProvider(app));
    const views = app.make<ViewFactory>('view');

    writeFileSync(join(base, 'resources/views/components/chip.html'), '<code>{{ $slot }}</code>');
    views.component('panel', Panel);
    writeFileSync(
      join(base, 'resources/views/home.html'),
      '<x-panel tone="dark" id="p1">{{ title }}<x-chip>c1</x-chip></x-panel>@guest is-guest@endguest'
    );

    const html = await views.make('home', { title: 'Hello' }).render();
    expect(html).toBe('<div class="panel-dark" id="p1">Hello<code>c1</code></div> is-guest');
  });
});
