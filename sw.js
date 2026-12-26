// A worker can only wait for input in a synchronous request.  Answer the
// requests of Lisp's worker for "stdin" when the page has a line.
//
// The page keeps the lines and numbers them, so that none is lost when the
// browser stops this script or a request is repeated.

// Browsers abort requests that take minutes.  The worker repeats them.
const patience = 20000;

function nextLine(terminal, line) {
  return new Promise((resolve) => {
    const channel = new BroadcastChannel(terminal);
    const answer = (text, status) => {
      clearTimeout(timer);
      channel.close();
      resolve(new Response(text, { status }));
    };
    const timer = setTimeout(answer, patience, null, 204);
    channel.onmessage = ({ data }) => { if (data.line === line) answer(data.text, 200); };
    channel.postMessage({ wanted: line });
  });
}

// A worker can only expand a file while Lisp isn't running.  The file has to be from the
// same build as the core, see current in worker.js.
async function expanded(url) {
  const response = await fetch(url, { cache: 'no-cache' })
    .catch(() => fetch(url, { cache: 'force-cache' }));
  if (!response.ok) return response;
  const file = await response.blob();
  // The browser has already expanded it if there was a Content-Encoding.
  const [first, second] = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  return new Response(first === 0x1f && second === 0x8b
    ? file.stream().pipeThrough(new DecompressionStream('gzip')) : file);
}

addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.searchParams.has('expanded')) {
    event.respondWith(expanded(url.href.split('?')[0] + '.gz'));
    return;
  }
  if (url.href.split('?')[0] !== registration.scope + 'stdin') return;
  const terminal = url.searchParams.get('terminal');
  // The worker sends a request without a terminal to see if this works.
  event.respondWith(terminal ? nextLine(terminal, Number(url.searchParams.get('line')))
                             : new Response(null, { status: 204 }));
});

// Control the page that registers this without a reload.
addEventListener('install', () => skipWaiting());
addEventListener('activate', (event) => event.waitUntil(clients.claim()));
addEventListener('message', (event) => event.waitUntil(clients.claim()));
