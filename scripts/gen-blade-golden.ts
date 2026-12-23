/**
 * Regenerate tests/View/__fixtures__/directive-golden.json from the current
 * TemplateCompiler output. Run: npx tsx scripts/gen-blade-golden.ts
 * The fixture is the golden record of compiled ASTs; review diffs when the
 * compiler changes.
 */
import { writeFileSync, mkdirSync } from 'fs';
import { dirname, join } from 'path';
import { TemplateCompiler } from '../src/View/Compilers/TemplateCompiler';

const sources: Record<string, string> = {
  'echo-escape': 'A {{ name }} B {!! html !!} C @{{ client }} D {{{ legacy }}}',
  comments: 'a{{-- hidden {{ x }} --}}b',
  'verbatim-nested': '@verbatim {{ a }} @if(x) @endverbatim after',
  'escaped-directive': '\\@auth(x) @@guest plain@mail.com',
  'unless-else': '@unless($admin)G@else H@endunless',
  'isset-chain': '@isset(a, b)X@else Y@endisset',
  'empty-fallback': '@empty(items)None@else{{ count(items) }}@endempty',
  'auth-guard-nested': "@auth('api')@if(a)1@endif@elseauth B@else G@endauth",
  'guest-simple': '@guest G@endguest',
  'can-elsecan': "@can('update', $post)U@elsecan('view')V@else X@endcan",
  'canany-args': "@canany(['activate', 'destroy'], $model)Y@else N@endcanany",
  'cannot-block': "@cannot('delete', $post)D@endcannot",
  'env-chain': "@env('production', 'local')P@else S@endenv",
  'production-block': '@production PR@endproduction',
  'hassection-else': "@hasSection('nav')Y@else N@endif",
  sectionmissing: "@sectionMissing('foot')M@endif",
  'pushonce-prepend': "@pushOnce('scripts', 'chart')<script>c</script>@endpushOnce@prepend('head')<meta>@endprepend",
  'include-family':
    "@includeWhen($auth, 'partials.a', ['x' => 1])@includeUnless($guest, 'partials.b')@includeFirst(['a', 'b'], $data)",
  'error-bag': "@error('email', 'login')<i>{{ $message }}</i>@enderror",
  'session-block': "@session('status')<div>{{ $value }}</div>@endsession",
  'context-block': "@context('request.id'){{$value}}@endcontext",
  'fragment-block': "@fragment('cart', ['full' => true])<p>total</p>@endfragment",
  'use-alias': "@use('App.Ensembles.Post', 'Post')",
  'use-array': "@use(['App.Support.Str', 'App.Ensembles.User' => 'Account'])",
  'flag-attributes': '@checked($on) @selected($on) @disabled(!$on) @readonly($on) @required($on)',
  'aware-directive': "@aware(['type', 'tone' => 'warm'])",
  'js-json-echo': '@js($config)@json($user)',
  'csrf-method': '@csrf@method("PUT")',
  'lang-choice': "@lang('messages.hi', ['name' => $n])@choice('apples', $count)",
  'class-style-attr': "@class(['btn', 'btn-lg' => $lg])@style(['color' => $c])",
  'inline-php': '@php($total = 1)@php $x = 2 @endphp',
  'component-tag-rich':
    '<x-alert type="error" :count="$posts" @click="go()" ::data-x="1" disabled>{{ name }}</x-alert>',
  'component-slot-tag': '<x-card><x-slot:footer>F</x-slot>B</x-card>',
  'component-self-closing-nested':
    '<div><x-ui.button label="Go" /><x-dynamic-component :component="which">S</x-dynamic-component></div>',
  'block-in-tag': '@if($a)<x-alert>@foreach(items as i){{ i }}@endforeach</x-alert>@endif',
  'component-directive-slot': "@component('panels.flat')@slot('title')T@endslot body@endcomponent",
  'once-block': "@once('hero')H@endonce",
  'extends-yield': "@extends('layouts.app', ['a' => 1])@yield('title', 'T')@stack('scripts')",
};

const compiler = new TemplateCompiler();
const golden: Record<string, { source: string; ast: unknown[] }> = {};

for (const [key, source] of Object.entries(sources)) {
  golden[key] = { source, ast: compiler.compile(source) };
}

const out = join(process.cwd(), 'tests/View/__fixtures__/directive-golden.json');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(golden, null, 2) + '\n', 'utf8');
console.log(`wrote ${Object.keys(golden).length} golden entries -> ${out}`);
