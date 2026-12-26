// What Lisp does to the page's objects, for which it sends messages from its
// worker.  See Calling JavaScript in design.html.
//
// A message has a list of operations, { operation, values }, and the number of a
// line of input as which Lisp waits for the result of the last one, if it does.  A
// value is one of
//   { value }                    a string, a number, a boolean, or data to copy
//   { special }                  a number that JSON doesn't have, or a BigInt
//   { object, name, fields }     the number of an object of the page
//   { ours }                     the number of a function of the worker
//   { array } or { properties }  from the worker, the elements or entries of a copy

// POST sends messages to the worker, ANSWER the text of a line, and REPORT shows an
// error in an operation that Lisp doesn't wait for.
function servePage({ post, answer, report }) {
  // The worker handles messages when Lisp is idle, or when Lisp waits for events, for
  // which it asks as for a line of input.  So keep them until it says that it has
  // handled them.  Post no others until then, as it can't take them while Lisp runs.
  let messages = [], last = 0, posted = false;
  let waiting = null;    // { line, timer } while Lisp waits
  function send(message) {
    messages.push({ number: ++last, ...message });
    if (waiting) give();
    postMessages();
  }
  function postMessages() {
    if (posted || !messages.length) return;
    posted = true;
    post(messages);
  }
  function give() {
    const { line, timer } = waiting;
    waiting = null;
    clearTimeout(timer);
    answer(line, JSON.stringify(messages));
  }
  function forget(handled) { messages = messages.filter(({ number }) => number > handled); }

  const lent = new Lent();
  // The worker knows the numbers of these.
  lent.number(window);
  lent.number(document);

  const numbers = new WeakMap(); // of the functions that stand for those of the worker
  const functions = new Borrowed((number) => {
    const f = (...values) => send({ call: number, values: values.map(encode) });
    numbers.set(f, number);
    return f;
  }, (returned) => send({ returned }));

  function encode(x) {
    switch (typeof x) {
      case 'undefined': return {};
      case 'boolean':
      case 'string': return { value: x };
      case 'number': return JSON.stringify(x) === String(x) && !Object.is(x, -0) ? { value: x }
                          : { special: Object.is(x, -0) ? '-0' : String(x) };
      case 'bigint': return { special: `${x}n` };
    }
    if (x === null) return { value: null };
    if (numbers.has(x)) return { ours: numbers.get(x) };
    return { object: lent.number(x), name: describe(x), fields: x instanceof Event ? fields(x) : undefined };
  }

  // An event's fields don't change, so send them along.
  function fields(event) {
    const entries = [];
    for (const key in event) {
      const value = event[key];
      if (value === null || !['object', 'function'].includes(typeof value)) entries.push([key, encode(value)]);
    }
    return entries;
  }

  function decode(x) {
    if ('object' in x) return lent.get(x.object);
    if ('ours' in x) return functions.get(x.ours);
    if (x.array) return x.array.map(decode);
    if (x.properties) return Object.fromEntries(x.properties.map(([key, value]) => [key, decode(value)]));
    return x.value;
  }

  // as JS.describe and JS.perform in src/runtime/wasm/javascript.js
  function describe(x) {
    if (x instanceof Error) return String(x);
    if (typeof x === 'function') return `function ${x.name}`;
    return Object.prototype.toString.call(x).slice(8, -1);
  }
  function check(f, name) {
    if (typeof f !== 'function') throw new TypeError(`${name} is not a function`);
    return f;
  }
  function perform(operation, values) {
    const [object, key] = values;
    switch (operation) {
      case 0: return object[key];
      case 1: object[key] = values[2]; return;
      case 2: return Reflect.apply(check(object[key], key), object, values.slice(2));
      case 3: return check(object, describe(object))(...values.slice(1));
      case 4: return Reflect.construct(check(object, describe(object)), values.slice(1));
    }
  }

  return {
    // for the worker's messages of these types
    handled({ handled }) {
      forget(handled);
      posted = false;
      postMessages();
    },
    wait({ handled, milliseconds, line }) {
      forget(handled);
      waiting = { line };
      if (messages.length || !milliseconds) give();
      else if (milliseconds < Infinity) waiting.timer = setTimeout(give, milliseconds);
    },
    page({ operations, line }) {
      let result;
      operations.forEach(({ operation, values, returned }, i) => {
        if (returned) return lent.returned(returned);
        const last = line !== undefined && i === operations.length - 1;
        try {
          const value = perform(operation, values.map(decode));
          if (last) result = encode(value);
        } catch (error) {
          if (last) result = { thrown: encode(error) };
          else report(error);
        }
      });
      if (line !== undefined) answer(line, JSON.stringify(result));
    },
  };
}
