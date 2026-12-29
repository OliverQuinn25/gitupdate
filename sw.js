'use strict';
/*
 * Service worker: guarda apenas os ficheiros da própria app, para abrir sem rede.
 *
 * Nunca toca em pedidos a api.github.com nem em pedidos com token: esses
 * passam diretamente do navegador para o GitHub e não ficam em cache.
 */

// Todos os sites em utilizador.github.io partilham o mesmo espaço de caches.
// O prefixo garante que só apagamos as nossas, e não as de outra app.
const PREFIXO = 'zip-para-github:';
const CACHE = PREFIXO + 'v1';

const FICHEIROS = [
  './', 'index.html', 'style.css', 'app.js', 'jszip.min.js', 'manifest.json',
  'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png'
];
// Endereços absolutos, calculados a partir da pasta onde a app está alojada
const URLS = new Set(FICHEIROS.map((f) => new URL(f, self.registration.scope).href));

self.addEventListener('install', (evento) => {
  evento.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll([...URLS].map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (evento) => {
  evento.waitUntil(
    caches.keys()
      .then((nomes) => Promise.all(
        nomes.filter((n) => n.startsWith(PREFIXO) && n !== CACHE).map((n) => caches.delete(n))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (evento) => {
  const pedido = evento.request;
  const url = new URL(pedido.url);
  url.search = '';
  url.hash = '';

  // Só os ficheiros da lista. Tudo o resto (incluindo a API) segue sem intervenção.
  if (pedido.method !== 'GET' || pedido.headers.has('Authorization') || !URLS.has(url.href)) return;

  // Rede primeiro, para receber sempre a versão mais recente; cache se não houver rede.
  evento.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const resposta = await fetch(pedido, { cache: 'no-cache' });
      if (resposta.ok) {
        evento.waitUntil(cache.put(url.href, resposta.clone()));
        return resposta;
      }
      return (await cache.match(url.href)) || resposta;
    } catch (erro) {
      const guardada = await cache.match(url.href);
      if (guardada) return guardada;
      throw erro;
    }
  })());
});
