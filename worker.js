// Run Lisp in a worker, as browsers refuse to compile a large module
// synchronously on the main thread.  The page makes a new worker to restart
// Lisp.

importScripts('references.js');

const post = (type, fields) => postMessage({ type, ...fields });

let pieces = [];      // of output
let operations = [];  // on the page's objects
let flushed = 0, since = 0, posts = 0;

function flush() {
  if (pieces.length) post('output', { pieces });
  if (operations.length) post('page', { operations });
  pieces = [];
  operations = [];
  flushed = performance.now();
}

// Lisp can print faster than the page can handle messages, and then nothing else
// happens there.  So after 200 messages in 50 ms, collect the output of the rest of
// that time.
function output(text, className) {
  const last = pieces.at(-1);
  if (last && last.className === className) last.text += text;
  else pieces.push({ text, className });
  const now = performance.now();
  if (now - since > 50) {
    since = now;
    posts = 0;
  }
  if (posts++ < 200) flush();
}

let started = 0;
let dead = false;
let ready = false;

// The name of the page's channel for terminal input, see sw.js.  If it is
// null, the terminal is at end of file, and errors don't enter the debugger.
let terminal = null;
let line = 0;         // the number of lines read
let typed = [], at = 0;

// Send a message for which the page answers with a line, and return that.
function ask(type, fields) {
  flush();
  post(type, { ...fields, line });
  for (let failures = 0; failures < 10;) {
    const request = new XMLHttpRequest();
    request.open('GET', `stdin?terminal=${terminal}&line=${line}`, false);
    try { request.send(); } catch { failures++; continue; }
    if (request.status === 200) {
      line++;
      return request.responseText;
    }
    if (request.status !== 204) failures++;
  }
  return '';
}

function typedByte() {
  if (!terminal) return null;
  if (at === typed.length) {
    typed = new TextEncoder().encode(ask('read'));
    at = 0;
  }
  // An empty string is end of file.
  return typed.length ? typed[at++] : null;
}

// Some browsers may not pass synchronous requests to service workers.
function serviceWorkerAnswers() {
  const request = new XMLHttpRequest();
  request.open('GET', 'stdin', false);
  try { request.send(); } catch { return false; }
  return request.status === 204;
}

// Lisp uses the page's objects like its own through this, see page.js.
class PageObject {
  constructor(number, name, fields = []) {
    this.number = number;
    this.name = name;
    this.fields = new Map(fields.map(([key, value]) => [key, decode(value)]));
  }
}
const pageObjects = new Borrowed((...details) => new PageObject(...details),
                                 (returned) => operations.push({ returned }));
const functions = new Lent();

function decode(x) {
  if (x.special) return x.special.endsWith('n') ? BigInt(x.special.slice(0, -1)) : Number(x.special);
  if ('object' in x) return pageObjects.get(x.object, x.name, x.fields);
  return 'ours' in x ? functions.get(x.ours) : x.value;
}

function encode(x) {
  if (x instanceof PageObject) return { object: x.number };
  if (typeof x === 'function') return { ours: functions.number(x) };
  if (Array.isArray(x)) return { array: x.map(encode) };
  if (x && Object.getPrototypeOf(x) === Object.prototype) {
    return { properties: Object.entries(x).map(([key, value]) => [key, encode(value)]) };
  }
  // This throws an error if the object can't be copied.
  if (x && typeof x === 'object' && !ArrayBuffer.isView(x)) structuredClone(x);
  return { value: x };
}

let handled = 0;      // the number of the last of the page's messages below that Lisp has handled

// The page sends messages with calls of Lisp's functions, usually for events, and with
// functions that it doesn't have any more.  Return whether there were any calls.
function handle(messages) {
  let called = false;
  for (const { number, call, values, returned } of messages) {
    if (number <= handled) continue;
    // Lisp may leave its function by a non-local exit.  The page sends the rest again.
    handled = number;
    if (returned) {
      functions.returned(returned);
    } else {
      called = true;
      functions.get(call)(...values.map(decode));
    }
  }
  return called;
}

const page = {
  window: pageObjects.get(0, 'Window'),
  document: pageObjects.get(1, 'HTMLDocument'),
  owns: (x) => x instanceof PageObject,
  // If the result isn't WANTED, an error is only shown.
  perform(operation, values, wanted) {
    const [object, key] = values;
    if (operation === 0 && object.fields.has(key)) return object.fields.get(key);
    const message = { operation, values: values.map(encode) };
    if (!wanted) {
      // The browser could show a picture that isn't finished if these weren't sent together.
      operations.push(message);
      if (performance.now() - flushed > 50) flush();
      return undefined;
    }
    if (!terminal) throw new Error('The page can only answer Lisp if there is a service worker');
    const text = ask('page', { operations: [...operations.splice(0), message] });
    if (!text) throw new Error('The page did not answer');
    const result = JSON.parse(text);
    if (result.thrown) throw decode(result.thrown);
    return decode(result);
  },
  // Lisp isn't idle, but it waits for events for at most MILLISECONDS.
  wait(milliseconds) {
    if (!terminal) throw new Error('Lisp can only wait for events if there is a service worker');
    const text = ask('wait', { handled, milliseconds });
    if (!text) throw new Error('The page did not answer');
    return handle(JSON.parse(text));
  },
};

// Lisp has crashed, or exited if there is a CODE.
function die(reason, code) {
  if (dead) return;
  dead = true;
  flush();
  post('dead', { reason, code });
}

// The runtime and the core have to be from the same build, so ask the server
// whether the files in the browser's cache are current.  Without a connection,
// use them as they are.
async function current(name) {
  let problem;
  try {
    const response = await fetch(name, { cache: 'no-cache' })
      .catch(() => fetch(name, { cache: 'force-cache' }));
    if (response.ok) return response;
    problem = `the server answered ${response.status}`;
  } catch (error) {
    problem = error.message;
  }
  throw new Error(`${name} did not load: ${problem}`);
}

// This updates the cache, from which importScripts and sbcl.js then load.
const runtime = Promise.all(['sbcl.js', 'sbcl.wasm']
  .map(async (name) => (await current(name)).arrayBuffer()));

// The file is compressed, since web hosts limit the size of files, and not
// all of them compress a core.
async function download() {
  const response = await current('sbcl.core.gz');
  const total = Number(response.headers.get('Content-Length')) || 0;
  const reader = response.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    post('progress', { loaded, total });
  }
  return new Blob(chunks);
}

async function expand(file) {
  // The browser has already expanded it if there was a Content-Encoding.
  const magic = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  let stream = file.stream();
  if (magic[0] === 0x1f && magic[1] === 0x8b) stream = stream.pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// The fasls of the contribs are in one compressed file, which starts with a
// line of JSON that has their names and sizes.  REQUIRE looks for others on the
// server, where NAME.fasl.gz has to be next to the page.
async function loadContribs() {
  try {
    const bytes = await expand(await (await current('contrib.bin.gz')).blob());
    let at = bytes.indexOf(10) + 1;
    for (const [name, size] of JSON.parse(new TextDecoder().decode(bytes.subarray(0, at)))) {
      Module.FS.writeFile(`/lib/sbcl/contrib/${name}`, bytes.subarray(at, at + size));
      at += size;
    }
  } catch (error) {
    output(`; REQUIRE will not find the contribs: ${error.message}\n`, 'err');
  }
  const { FS } = Module;
  const { node } = FS.lookupPath('/lib/sbcl/contrib');
  const { lookup } = node.node_ops;
  node.node_ops = {
    ...node.node_ops,
    // This gets the names of files that aren't there.
    lookup(directory, name) {
      const request = new XMLHttpRequest();
      request.open('GET', `${name}?expanded`, false);
      request.responseType = 'arraybuffer';
      if (terminal && name.endsWith('.fasl')) {
        flush();
        try { request.send(); } catch { /* The status is 0. */ }
      }
      if (request.status !== 200) return lookup(directory, name);
      const file = directory.node_ops.mknod(directory, name, 0o100444, 0);
      file.contents = new Uint8Array(request.response);
      file.usedBytes = file.contents.length;
      return file;
    },
  };
}
let contribs;         // a promise for when they are there

// Hash the runtime and the core.  crypto.subtle needs a secure context.
async function identify(core) {
  if (!crypto.subtle) return 'unknown';
  const hash = async (bytes) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hashes = await Promise.all([...await runtime, core].map(hash));
  const whole = await hash(await new Blob(hashes).arrayBuffer());
  return Array.from(whole.subarray(0, 6), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Return the core to start.  An image runs only in the build that saved it,
// and the page may have been updated since then.
async function choose(image) {
  const file = await download();
  // Lisp can start without these, so they don't slow down the core.
  contribs = loadContribs();
  post('status', { text: 'Expanding the core' });
  const core = await expand(file);
  const build = await identify(core);
  post('build', { id: build });
  if (image?.build === build) {
    // Its toplevel function may use them.
    await contribs;
    return image.bytes;
  }
  if (image) {
    output(`; That image was saved by build ${image.build}, and this page is now ` +
           `build ${build}. Starting a new Lisp instead.\n`, 'err');
  }
  return core;
}

// the image in the page's first message, if any
let start;
const requested = new Promise((resolve) => { start = resolve; });

// Give the page the core that SAVE-LISP-AND-DIE wrote, as the file system
// goes away with this worker.
function sendImage() {
  const { FS } = Module;
  for (const directory of ['/tmp', '', '/home/web_user']) {
    for (const name of FS.readdir(directory || '/')) {
      const path = `${directory}/${name}`;
      if (!FS.isFile(FS.stat(path).mode)) continue;
      const bytes = FS.readFile(path);
      // the magic number of a core
      if (String.fromCharCode(...bytes.subarray(0, 4)) !== 'LCBS') continue;
      postMessage({ type: 'image', name, bytes }, [bytes.buffer]);
      return;
    }
  }
}

var Module = {
  arguments: ['--core', '/lib/sbcl/sbcl.core', '--disable-ldb'],
  preRun: [() => {
    const { FS } = Module;
    // The standard input, standard output and *DEBUG-IO* are all /dev/tty.
    const stream = FS.open('/dev/tty', 'r+');
    const { tty, stream_ops } = stream;
    FS.close(stream);
    tty.ops = { ...tty.ops, get_char: typedByte };
    // Emscripten would keep an incomplete line until the rest of it is written.
    const lispOut = new TextDecoder(), lispErr = new TextDecoder();
    stream_ops.write = (to, buffer, offset, length) => {
      const decoder = to.tty === tty ? lispOut : lispErr;
      output(decoder.decode(buffer.slice(offset, offset + length), { stream: true }),
             decoder === lispErr ? 'err' : undefined);
      return length;
    };
    FS.mkdirTree('/lib/sbcl/contrib');
    Module.addRunDependency('core');
    requested.then(choose).then((core) => {
      FS.writeFile('/lib/sbcl/sbcl.core', core, { canOwn: true });
      post('status', { text: 'Starting Lisp' });
      started = performance.now();
      Module.removeRunDependency('core');
    }).catch((error) => die(error.message));
  }],
  // called when main has returned
  postRun: [() => {
    if (dead) return;
    ready = true;
    // The core is in Lisp's memory now.
    Module.FS.unlink('/lib/sbcl/sbcl.core');
    flush();
    post('ready', { seconds: (performance.now() - started) / 1000 });
  }],
  onAbort: (what) => die(`aborted: ${what}`),
  // An image saved with :TOPLEVEL runs that function in main, and exits.
  // Later exits are exceptions in callLisp below.
  onExit: (code) => { if (!ready) die(null, code); },
  // The runtime calls this with a function for a timer or an event while Lisp is idle.
  runLisp: (code) => callLisp(code, 'idle'),
  // and this before it sleeps
  flush,
  page,
};

// Call CODE, which runs Lisp, and then tell the page with a message of TYPE.
// (sbcl.js has a function called run.)
function callLisp(code, type) {
  if (dead) return;
  flushed = performance.now();
  let value;
  try {
    value = code();
  } catch (error) {
    // This is an exit or a trap, and Lisp can't continue after either.
    if (error.name === 'ExitStatus') sendImage();
    die(String(error), error.status);
    return;
  }
  flush();
  post(type);
  return value;
}

onmessage = ({ data }) => {
  if (data.type === 'start') {
    if (data.terminal && serviceWorkerAnswers()) terminal = data.terminal;
    start(data.image);
  }
  if (data.type === 'page') {
    handle(data.messages);
    post('handled', { handled });
  }
  if (data.type === 'eval') {
    contribs
      .then(() => callLisp(() => Module.ccall('wasm_eval', 'number', ['string', 'number'],
                                              [data.text, terminal ? 1 : 0]), 'done'))
      .catch((error) => die(error.message));
  }
};

runtime
  .then(() => {
    importScripts('sbcl.js');
    // As in a script of the page, "document.title" is the page's title.
    Object.assign(globalThis, { window: page.window, document: page.document });
  })
  .catch((error) => die(error.message));
