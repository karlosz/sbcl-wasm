// How the page and Lisp's worker refer to each other's objects, for both.
//
// One side lends an object by sending its number.  The other makes something
// that stands for it, and returns it when that is garbage.  As the number may
// be sent again meanwhile, both count how often.

// what this side has lent
class Lent {
  #objects = new Map();  // by number, { object, times }
  #numbers = new Map();
  #last = 0;

  // Return the number of OBJECT to send it once.
  number(object) {
    let number = this.#numbers.get(object);
    if (number === undefined) {
      number = this.#last++;
      this.#numbers.set(object, number);
      this.#objects.set(number, { object, times: 0 });
    }
    this.#objects.get(number).times++;
    return number;
  }

  get(number) { return this.#objects.get(number).object; }

  returned({ number, times }) {
    const entry = this.#objects.get(number);
    entry.times -= times;
    if (entry.times) return;
    this.#objects.delete(number);
    this.#numbers.delete(entry.object);
  }
}

// what this side has borrowed
class Borrowed {
  #entries = new Map();  // by number, { reference, times }
  #registry;

  // MAKE gets a number and what else came with it, and returns what stands for the
  // object.  GIVE_BACK sends the argument of Lent.returned.
  constructor(make, giveBack) {
    this.make = make;
    this.#registry = new FinalizationRegistry((number) => {
      const entry = this.#entries.get(number);
      if (!entry || entry.reference.deref()) return;
      this.#entries.delete(number);
      giveBack({ number, times: entry.times });
    });
  }

  // Return what stands for the object with this number, which has come once more.
  get(number, ...details) {
    const entry = this.#entries.get(number) ?? { times: 0 };
    entry.times++;
    let object = entry.reference?.deref();
    if (!object) {
      object = this.make(number, ...details);
      entry.reference = new WeakRef(object);
      this.#entries.set(number, entry);
      this.#registry.register(object, number);
    }
    return object;
  }
}
