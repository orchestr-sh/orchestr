import { describe, it, expect, afterEach } from 'vitest';
import {
  Macroable,
  applyMacroable,
  flushMacros,
  getMacro,
  hasMacro,
  macroCall,
  mixinMacros,
  registerMacro,
  staticMacroCall,
} from '@/Support/Traits/Macroable';

class Account extends Macroable {
  constructor(public owner: string) {
    super();
  }

  balance(): number {
    return 0;
  }
}

class SavingsAccount extends Account {}

const Service = applyMacroable(class Service {});

/**
 * Macros are installed at runtime, so callers describe them the way Laravel's
 * PHPDoc `@method` annotations do: through declaration merging. The casts below
 * show the alternative - reaching a macro through `any` - which is what a caller
 * without merged types would write.
 */
interface Account {
  charge(amount: number, times?: number): string;
  explicit(suffix: string): string;
  greet(): string;
  helper(): string;
  kind(): string;
  label(): string;
  ownerUpper(): string;
  present(): string;
  shout(): string;
  source(): string;
  temporary(): string;
  viaHelper(): string;
  whisper(): string;
}

describe('Macroable', () => {
  afterEach(() => {
    Account.flushMacros();
    SavingsAccount.flushMacros();
    Service.flushMacros();
  });

  describe('macro()', () => {
    it('registers a macro that is callable as a method', () => {
      Account.macro('greet', function (this: Account) {
        return `Hello, ${this.owner}`;
      });

      expect(new Account('Sam').greet()).toBe('Hello, Sam');
    });

    it('binds this to the calling instance', () => {
      Account.macro('ownerUpper', function (this: Account) {
        return this.owner.toUpperCase();
      });

      const first = new Account('sam');
      const second = new Account('ada');

      expect(first.ownerUpper()).toBe('SAM');
      expect(second.ownerUpper()).toBe('ADA');
    });

    it('passes arguments through to the macro', () => {
      Account.macro('charge', function (this: Account, amount: number, times: number = 1) {
        return `${this.owner}:${amount * times}`;
      });

      expect(new Account('Sam').charge(5, 3)).toBe('Sam:15');
      expect(new Account('Sam').charge(5)).toBe('Sam:5');
    });

    it('reports registered macros through hasMacro()', () => {
      expect(Account.hasMacro('missing')).toBe(false);

      Account.macro('missing', () => 'here');

      expect(Account.hasMacro('missing')).toBe(true);
    });

    it('lets a later registration override an earlier one', () => {
      Account.macro('label', () => 'first');
      Account.macro('label', () => 'second');

      expect(new Account('Sam').label()).toBe('second');
    });

    it('rejects names that cannot be macros', () => {
      expect(() => Account.macro('', () => 1)).toThrow('A macro name must be a non-empty string.');
      expect(() => Account.macro('constructor', () => 1)).toThrow('The macro name [constructor] is reserved.');
      expect(() => Account.macro('nope', undefined as any)).toThrow('The macro [nope] must be a callable.');
    });
  });

  describe('inheritance', () => {
    it('exposes parent macros on subclasses', () => {
      Account.macro('source', function (this: Account) {
        return this.owner;
      });

      expect(SavingsAccount.hasMacro('source')).toBe(true);
      expect(new SavingsAccount('Ada').source()).toBe('Ada');
    });

    it('lets a subclass register its own macro without touching the parent', () => {
      Account.macro('kind', () => 'account');
      SavingsAccount.macro('kind', () => 'savings');

      expect(new Account('Sam').kind()).toBe('account');
      expect(new SavingsAccount('Ada').kind()).toBe('savings');

      SavingsAccount.flushMacros();

      expect(new SavingsAccount('Ada').kind()).toBe('account');
    });

    it('keeps a real method ahead of a macro, like PHP __call', () => {
      Account.macro('balance', () => 999);

      expect(new Account('Sam').balance()).toBe(0);
      expect(macroCall(new Account('Sam'), 'balance')).toBe(999);
    });
  });

  describe('flushMacros()', () => {
    it('removes macros and the methods they installed', () => {
      Account.macro('temporary', () => 'value');

      expect(new Account('Sam').temporary()).toBe('value');

      Account.flushMacros();

      expect(Account.hasMacro('temporary')).toBe(false);
      expect((new Account('Sam') as any).temporary).toBeUndefined();
    });

    it('leaves macros registered on other classes alone', () => {
      Account.macro('shared', () => 'account');
      applyMacroable(Service).macro('shared', () => 'service');

      Service.flushMacros();

      expect(Account.hasMacro('shared')).toBe(true);
      expect(hasMacro(Service, 'shared')).toBe(false);
    });
  });

  describe('mixin()', () => {
    it('mixes every method of an object into the class', () => {
      const formatter = {
        shout(this: Account) {
          return this.owner.toUpperCase();
        },
        whisper(this: Account) {
          return this.owner.toLowerCase();
        },
      };

      Account.mixin(formatter);

      expect(new Account('Sam').shout()).toBe('SAM');
      expect(new Account('Sam').whisper()).toBe('sam');
    });

    it('mixes the methods of a class instance, including inherited ones', () => {
      class Presenter {
        present(this: Account): string {
          return `account:${this.owner}`;
        }

        /**
         * TypeScript visibility is compile-time only, so - like a PHP protected
         * method - this is mixed in too.
         */
        private helper(): string {
          return 'hidden';
        }

        viaHelper(this: Account): string {
          return `${this.owner}:${(this as any).helper()}`;
        }
      }

      Account.mixin(new Presenter());

      expect(new Account('Sam').present()).toBe('account:Sam');
      expect(new Account('Sam').viaHelper()).toBe('Sam:hidden');
    });

    it('keeps existing macros when replace is false', () => {
      Account.macro('label', () => 'original');

      Account.mixin({ label: () => 'mixed' }, false);

      expect(new Account('Sam').label()).toBe('original');

      Account.mixin({ label: () => 'mixed' });

      expect(new Account('Sam').label()).toBe('mixed');
    });

    it('ignores non-method properties', () => {
      Account.mixin({ notAFunction: 42 });

      expect(Account.hasMacro('notAFunction')).toBe(false);
    });
  });

  describe('macroCall() / staticMacroCall()', () => {
    it('calls a macro with an explicit instance', () => {
      registerMacro(Account, 'explicit', function (this: Account, suffix: string) {
        return `${this.owner}${suffix}`;
      });

      expect(macroCall(new Account('Sam'), 'explicit', ['!'])).toBe('Sam!');
      expect(getMacro(Account, 'explicit')).toBeTypeOf('function');
      expect(getMacro(Account, 'absent')).toBeUndefined();
    });

    it('throws Laravel-shaped errors for unknown macros', () => {
      expect(() => macroCall(new Account('Sam'), 'absent')).toThrow('Method Account::absent does not exist.');
      expect(() => staticMacroCall(Account, 'absent')).toThrow('Method Account::absent does not exist.');
    });

    it('calls static macros with the class as this', () => {
      Account.macro('makeNamed', function (this: typeof Account, owner: string) {
        return new this(owner);
      });

      const created = staticMacroCall(Account, 'makeNamed', ['Ada']);

      expect(created).toBeInstanceOf(Account);
      expect(created.owner).toBe('Ada');
    });

    it('also makes a static macro callable on the class itself', () => {
      Account.macro('anonymous', () => new Account('ghost'));

      expect((Account as any).anonymous().owner).toBe('ghost');

      Account.flushMacros();

      expect((Account as any).anonymous).toBeUndefined();
    });

    it('never lets a macro shadow a real static', () => {
      expect(typeof Account.macro).toBe('function');

      registerMacro(Account, 'macro', () => 'shadowed');

      expect((Account as any).macro).toBeTypeOf('function');
      expect(macroCall(new Account('Sam'), 'macro')).toBe('shadowed');
    });
  });

  describe('applyMacroable()', () => {
    it('gives a plain class the whole macro API', () => {
      expect(typeof (Service as any).macro).toBe('function');

      applyMacroable(Service).macro('ping', function (this: any) {
        return this.constructor.name;
      });

      expect(Service.hasMacro('ping')).toBe(true);
      expect(new (Service as any)().ping()).toBe('Service');
    });
  });
});
