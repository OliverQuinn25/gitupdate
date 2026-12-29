'use strict';
/*
 * ZIP para GitHub
 * ---------------
 * App 100% no navegador: lê um ZIP, compara-o com uma branch e envia as
 * diferenças num único commit através da Git Data API.
 *
 * Índice:
 *   1. Utilitários          5. Leitura do ZIP
 *   2. Estado               6. Comparação com o repositório
 *   3. API do GitHub        7. Envio do commit
 *   4. Conta e repositório  8. Painel e arranque
 */

/* ===================================================================== */
/* 1. Utilitários                                                         */
/* ===================================================================== */

const $ = (id) => document.getElementById(id);

/** Cria um elemento. O texto entra sempre por textContent, nunca como HTML. */
function el(tag, props = {}, ...filhos) {
  const no = Object.assign(document.createElement(tag), props);
  no.append(...filhos);
  return no;
}

const plural = (n, um, varios) => `${n.toLocaleString('pt-PT')} ${n === 1 ? um : varios}`;
const nFicheiros = (n) => plural(n, 'ficheiro', 'ficheiros');

function tamanhoLegivel(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const unidades = ['KB', 'MB', 'GB'];
  let valor = bytes / 1024;
  let i = 0;
  while (valor >= 1024 && i < unidades.length - 1) { valor /= 1024; i++; }
  return `${valor.toLocaleString('pt-PT', { maximumFractionDigits: 1 })} ${unidades[i]}`;
}

/** Erro cuja mensagem já está pronta para mostrar à pessoa. */
class ErroApp extends Error {}

/** Espera que respeita o cancelamento. */
function esperar(ms, sinal) {
  return new Promise((resolver, rejeitar) => {
    const cancelar = () => { clearTimeout(t); rejeitar(new DOMException('Cancelado', 'AbortError')); };
    const t = setTimeout(() => { sinal?.removeEventListener('abort', cancelar); resolver(); }, ms);
    if (sinal?.aborted) cancelar();
    else sinal?.addEventListener('abort', cancelar, { once: true });
  });
}

/** Deixa o navegador redesenhar o ecrã durante trabalhos longos. */
const respirar = () => new Promise((r) => setTimeout(r));

/** localStorage pode estar bloqueado (modo privado, por exemplo). */
const arquivo = {
  // Prefixo próprio: em utilizador.github.io o localStorage é comum a todos os sites
  prefixo: 'zip-para-github:',
  ler(chave) { try { return localStorage.getItem(this.prefixo + chave); } catch { return null; } },
  gravar(chave, valor) { try { localStorage.setItem(this.prefixo + chave, valor); return true; } catch { return false; } },
  apagar(chave) { try { localStorage.removeItem(this.prefixo + chave); } catch { /* nada a fazer */ } }
};

/* ===================================================================== */
/* 2. Estado                                                              */
/* ===================================================================== */

const estado = {
  token: '',
  scopes: null,         // só os tokens classic indicam os scopes; null = desconhecido
  repos: [],
  repo: null,
  ficheiros: [],        // conteúdo do ZIP, ver lerZip()
  raiz: '',             // pasta raiz única detetada, com "/" no fim
  limiteLista: 200,     // linhas visíveis na lista de ficheiros
  mensagemEditada: false,
  plano: null,          // resultado da última comparação
  operacao: null,       // AbortController da comparação ou envio em curso
  semRetorno: false     // true enquanto a branch está a ser atualizada
};

// Blobs já aceites pelo GitHub nesta sessão ("dono/repo:sha").
// Se o envio falhar a meio, a nova tentativa não os repete.
const blobsEnviados = new Set();

/* ===================================================================== */
/* 3. API do GitHub                                                       */
/* ===================================================================== */

const API = 'https://api.github.com';

class ErroApi extends Error {
  constructor(resposta, corpo) {
    super(corpo?.message || `HTTP ${resposta.status}`);
    this.status = resposta.status;
    this.detalhes = (corpo?.errors || []).map((e) => e?.message || '').filter(Boolean).join(' ');
    this.restantes = resposta.headers.get('x-ratelimit-remaining');
    this.reposicao = Number(resposta.headers.get('x-ratelimit-reset')) * 1000;
    this.esperarSeg = Number(resposta.headers.get('retry-after')) || 0;
  }
  get textoCompleto() { return [this.message, this.detalhes].filter(Boolean).join(' '); }
  get limitePrimario() { return [403, 429].includes(this.status) && this.restantes === '0'; }
  get limiteSecundario() {
    return !this.limitePrimario && (this.status === 429 ||
      (this.status === 403 && (this.esperarSeg > 0 || /secondary rate|abuse/i.test(this.message))));
  }
}

/**
 * Faz um pedido à API, com novas tentativas para falhas passageiras.
 * - repetir: só para pedidos que se podem repetir sem efeitos a dobrar.
 * - aoEsperar(segundos): chamado enquanto se aguarda pelo limite de taxa.
 */
async function api(metodo, caminho, { corpo, sinal, repetir = true, aoEsperar } = {}) {
  const maximo = repetir ? 4 : 1;
  for (let tentativa = 1; ; tentativa++) {
    try {
      const resposta = await fetch(API + caminho, {
        method: metodo,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${estado.token}`,
          ...(corpo ? { 'Content-Type': 'application/json' } : {})
        },
        body: corpo ? JSON.stringify(corpo) : undefined,
        // Sem cache: o GitHub permite 60 s de cache e isso devolveria um estado antigo da branch
        cache: 'no-store',
        credentials: 'omit',
        signal: sinal
      });
      const dados = await resposta.json().catch((e) => {
        if (e.name === 'AbortError' || resposta.ok) throw e;
        return null;
      });
      if (!resposta.ok) throw new ErroApi(resposta, dados);
      return { dados, cabecalhos: resposta.headers };
    } catch (erro) {
      if (erro.name === 'AbortError') throw erro;
      const daApi = erro instanceof ErroApi;
      const passageiro = !daApi || erro.status >= 500 || erro.limiteSecundario;
      if (!passageiro || tentativa >= maximo) throw erro;

      if (daApi && erro.limiteSecundario) {
        // Sem indicação do GitHub, a documentação manda esperar pelo menos um minuto
        const segundos = erro.esperarSeg || 60 * 2 ** (tentativa - 1);
        if (segundos > 300) throw erro;
        for (let s = segundos; s > 0; s--) { aoEsperar?.(s); await esperar(1000, sinal); }
      } else {
        await esperar(1000 * 2 ** (tentativa - 1), sinal);
      }
    }
  }
}

/** Percorre todas as páginas de uma listagem. */
async function apiTodas(caminho, sinal) {
  const tudo = [];
  for (let pagina = 1; ; pagina++) {
    const sep = caminho.includes('?') ? '&' : '?';
    const { dados } = await api('GET', `${caminho}${sep}per_page=100&page=${pagina}`, { sinal });
    tudo.push(...dados);
    if (dados.length < 100) return tudo;
  }
}

/** Codifica um caminho mantendo as barras (ex.: "feature/novo menu"). */
const codificar = (caminho) => caminho.split('/').map(encodeURIComponent).join('/');
const urlRepo = (repo) => `/repos/${codificar(repo.full_name)}`;

/** Traduz qualquer erro para uma explicação clara, com o que fazer a seguir. */
function explicarErro(erro, contexto = {}) {
  if (erro instanceof ErroApp) return erro.message;
  if (erro.name === 'NotReadableError' || erro.name === 'NotFoundError') {
    return 'O telemóvel deixou de dar acesso ao ficheiro. Escolhe o ZIP outra vez.';
  }
  if (!(erro instanceof ErroApi)) {
    // O fetch falha com TypeError quando não há ligação
    if (erro instanceof TypeError && /fetch|network|load failed/i.test(erro.message)) {
      return 'Não foi possível contactar o GitHub. Verifica a ligação à internet e tenta de novo.';
    }
    return `Ocorreu um erro inesperado: ${erro.message}`;
  }

  const original = `\n\nResposta do GitHub (${erro.status}): ${erro.textoCompleto}`;
  const texto = erro.textoCompleto;

  if (erro.status === 401) {
    return 'Token inválido, expirado ou revogado. Remove-o e entra com um token novo.';
  }
  if (erro.limitePrimario) {
    const hora = erro.reposicao
      ? new Date(erro.reposicao).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' })
      : 'daqui a uma hora';
    return `Atingiste o limite de pedidos da API do GitHub. Podes voltar a tentar às ${hora}.`.replace('às daqui', 'daqui');
  }
  if (erro.limiteSecundario) {
    return 'O GitHub limitou temporariamente os envios por serem muitos seguidos. Espera uns minutos e tenta de novo sem fechar a app: os ficheiros já enviados não se repetem.' + original;
  }
  if (/workflow/i.test(texto) || (contexto.workflows && [403, 404].includes(erro.status))) {
    return 'O envio inclui ficheiros em .github/workflows/ e o token não tem permissão para os alterar. Junta a permissão «Workflows: Read and write» (fine-grained) ou o scope «workflow» (classic), ou desmarca esses ficheiros.' + original;
  }
  if (/SAML|SSO/i.test(texto)) {
    return 'A organização exige que o token seja autorizado por SSO. Autoriza-o nas definições de tokens do GitHub.' + original;
  }
  if (/protected branch|rule violation|ruleset|required status|pull request/i.test(texto)) {
    return 'A branch está protegida e não aceita commits diretos. Escolhe outra branch ou altera as regras do repositório.' + original;
  }
  if (/secret/i.test(texto)) {
    return 'O GitHub bloqueou o envio porque encontrou o que parece ser uma chave ou palavra-passe nos ficheiros.' + original;
  }
  if (erro.status === 403 && /archived/i.test(texto)) {
    return 'O repositório está arquivado e só permite leitura.' + original;
  }
  if (erro.status === 403) {
    return 'O token não tem permissão para esta operação. Precisa de «Contents: Read and write» neste repositório (fine-grained) ou do scope «repo» (classic).' + original;
  }
  if (erro.status === 404) {
    return 'O GitHub não encontrou o repositório ou a branch, ou o token não lhes tem acesso. Num token fine-grained, confirma que este repositório está na lista e que tens «Contents: Read and write».' + original;
  }
  if (erro.status === 413) return 'Um dos ficheiros é grande demais para a API do GitHub.' + original;
  if (erro.status >= 500) return 'O GitHub está com problemas neste momento. Tenta de novo daqui a pouco.' + original;
  return 'O GitHub recusou o pedido.' + original;
}

/* ===================================================================== */
/* 4. Conta e repositório                                                 */
/* ===================================================================== */

function mostrarErroGeral(texto) {
  $('avisoGeral').textContent = texto || '';
  $('avisoGeral').hidden = !texto;
  if (texto) $('avisoGeral').scrollIntoView({ block: 'nearest' });
}

async function entrar(token, guardar) {
  mostrarErroGeral('');
  estado.token = token;
  $('btnEntrar').disabled = true;
  $('btnEntrar').textContent = 'A verificar…';
  try {
    const { dados, cabecalhos } = await api('GET', '/user');
    // A pessoa pode ter removido o token enquanto se esperava pela resposta
    if (estado.token !== token) return;
    const scopes = cabecalhos.get('x-oauth-scopes');
    estado.scopes = scopes && !token.startsWith('github_pat_') ? scopes.split(',').map((s) => s.trim()) : null;

    let nota = 'Token só em memória: desaparece ao fechar a app';
    if (guardar) {
      nota = arquivo.gravar('token', token)
        ? 'Token guardado neste navegador'
        : 'O navegador não permitiu guardar o token; fica só em memória';
    } else {
      arquivo.apagar('token');
    }
    $('token').value = '';
    $('nomeConta').textContent = dados.login;
    $('estadoToken').textContent = nota;
    $('formToken').hidden = true;
    $('contaAtiva').hidden = false;
    $('secRepo').hidden = false;
    if (estado.scopes && !estado.scopes.includes('repo') && !estado.scopes.includes('public_repo')) {
      mostrarErroGeral('Este token não tem o scope «repo», por isso não vai conseguir enviar ficheiros. Cria um novo com esse scope.');
    }
    await carregarRepos();
  } catch (erro) {
    // Um token inválido não fica guardado; numa falha de rede mantém-se
    if (erro.status === 401) arquivo.apagar('token');
    if (estado.token === token) {
      estado.token = '';
      $('token').value = erro.status === 401 ? '' : token;
      $('guardarToken').checked = guardar;
    }
    mostrarErroGeral(explicarErro(erro));
  } finally {
    $('btnEntrar').disabled = false;
    $('btnEntrar').textContent = 'Entrar';
  }
}

function limparToken() {
  arquivo.apagar('token');
  Object.assign(estado, { token: '', scopes: null, repos: [], repo: null, plano: null });
  $('token').value = '';
  $('guardarToken').checked = false;
  $('formToken').hidden = false;
  $('contaAtiva').hidden = true;
  for (const id of ['secRepo', 'secZip', 'secCommit', 'barraAcao']) $(id).hidden = true;
  mostrarErroGeral('');
}

async function carregarRepos() {
  $('escolhaRepo').hidden = false;
  $('repoAtivo').hidden = true;
  $('listaRepos').replaceChildren();
  $('estadoRepos').textContent = 'A carregar repositórios…';
  const token = estado.token;
  try {
    const repos = await apiTodas('/user/repos?sort=pushed');
    if (estado.token !== token) return;
    estado.repos = repos;
    desenharRepos();
    // Retoma o último destino usado, incluindo a branch
    let ultimo = null;
    try { ultimo = JSON.parse(arquivo.ler('ultimo-destino')); } catch { /* valor antigo ou estragado */ }
    const repo = ultimo && repos.find((r) => r.full_name === ultimo.repo);
    if (repo && podeEscrever(repo)) await escolherRepo(repo, ultimo.branch);
  } catch (erro) {
    if (estado.token !== token) return;
    $('estadoRepos').textContent = '';
    $('estadoRepos').append(
      explicarErro(erro), ' ',
      el('button', { type: 'button', className: 'discreto', textContent: 'Tentar de novo', onclick: carregarRepos })
    );
  }
}

const podeEscrever = (repo) => !repo.archived && repo.permissions?.push !== false;

function desenharRepos() {
  const normalizar = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const termos = normalizar($('pesquisa').value).split(/\s+/).filter(Boolean);
  const visiveis = estado.repos.filter((r) => {
    const texto = normalizar(`${r.full_name} ${r.description || ''}`);
    return termos.every((t) => texto.includes(t));
  });
  $('estadoRepos').textContent = !estado.repos.length
    ? 'Este token não dá acesso a nenhum repositório.'
    : visiveis.length ? plural(visiveis.length, 'repositório', 'repositórios') : 'Nenhum repositório corresponde à pesquisa.';
  $('listaRepos').replaceChildren(...visiveis.slice(0, 100).map((r) => {
    const etiquetas = [r.private ? 'Privado' : 'Público'];
    if (r.archived) etiquetas.push('arquivado');
    else if (!podeEscrever(r)) etiquetas.push('só leitura');
    return el('li', {}, el('button', { type: 'button', disabled: !podeEscrever(r), onclick: () => escolherRepo(r) },
      el('span', { textContent: r.full_name }), el('small', { textContent: etiquetas.join(', ') })));
  }));
}

async function escolherRepo(repo, branchPreferida) {
  mostrarErroGeral('');
  estado.repo = repo;
  $('escolhaRepo').hidden = true;
  $('repoAtivo').hidden = false;
  $('nomeRepo').textContent = repo.full_name;
  $('infoRepo').textContent = repo.private ? 'Privado' : 'Público';
  $('branch').disabled = true;
  $('branch').replaceChildren(new Option('A carregar branches…', ''));
  atualizarAcao();
  try {
    const nomes = (await apiTodas(`${urlRepo(repo)}/branches`)).map((b) => b.name);
    if (estado.repo !== repo) return; // entretanto foi escolhido outro
    // Repositório sem commits: a branch principal só passa a existir com o primeiro envio
    if (!nomes.length) {
      $('branch').replaceChildren(new Option(`${repo.default_branch} (repositório vazio)`, repo.default_branch));
    } else {
      $('branch').replaceChildren(...nomes.map((n) => new Option(n === repo.default_branch ? `${n} (principal)` : n, n)));
      $('branch').value = [branchPreferida, repo.default_branch, nomes[0]].find((n) => nomes.includes(n));
    }
    $('branch').disabled = false;
    lembrarDestino();
    $('secZip').hidden = false;
    atualizarAcao();
  } catch (erro) {
    if (estado.repo !== repo) return;
    mudarRepo();
    mostrarErroGeral(explicarErro(erro));
  }
}

function mudarRepo() {
  estado.repo = null;
  $('escolhaRepo').hidden = false;
  $('repoAtivo').hidden = true;
  desenharRepos();
  atualizarAcao();
}

function lembrarDestino() {
  arquivo.gravar('ultimo-destino', JSON.stringify({ repo: estado.repo.full_name, branch: $('branch').value }));
}

/* ===================================================================== */
/* 5. Leitura do ZIP                                                      */
/* ===================================================================== */

const LIMITE_FICHEIRO = 100 * 1024 * 1024; // o GitHub não aceita ficheiros acima de 100 MB

/** Lixo típico de sistemas e ferramentas, ignorado por defeito. */
function eLixo(caminho) {
  return caminho.split('/').some((p) =>
    p === '__MACOSX' || p === 'node_modules' || p === '.DS_Store' || p.startsWith('._') ||
    /^(thumbs\.db|desktop\.ini)$/i.test(p));
}
/** O interior de uma pasta .git nunca pode fazer parte de um commit. */
const eProibido = (caminho) => caminho.split('/').some((p) => p.toLowerCase() === '.git');
const eWorkflow = (caminho) => caminho.startsWith('.github/workflows/');

// Os ZIP criados no Windows podem trazer nomes na codificação antiga (CP850).
// Sem isto, "lavagem_óleo.png" chegava ao repositório com o nome estragado.
const CP850 = '\u00c7\u00fc\u00e9\u00e2\u00e4\u00e0\u00e5\u00e7\u00ea\u00eb\u00e8\u00ef\u00ee\u00ec\u00c4\u00c5\u00c9\u00e6\u00c6\u00f4\u00f6\u00f2\u00fb\u00f9\u00ff\u00d6\u00dc\u00f8\u00a3\u00d8\u00d7\u0192\u00e1\u00ed\u00f3\u00fa\u00f1\u00d1\u00aa\u00ba\u00bf\u00ae\u00ac\u00bd\u00bc\u00a1\u00ab\u00bb\u2591\u2592\u2593\u2502\u2524\u00c1\u00c2\u00c0\u00a9\u2563\u2551\u2557\u255d\u00a2\u00a5\u2510\u2514\u2534\u252c\u251c\u2500\u253c\u00e3\u00c3\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u00a4\u00f0\u00d0\u00ca\u00cb\u00c8\u0131\u00cd\u00ce\u00cf\u2518\u250c\u2588\u2584\u00a6\u00cc\u2580\u00d3\u00df\u00d4\u00d2\u00f5\u00d5\u00b5\u00fe\u00de\u00da\u00db\u00d9\u00fd\u00dd\u00af\u00b4\u00ad\u00b1\u2017\u00be\u00b6\u00a7\u00f7\u00b8\u00b0\u00a8\u00b7\u00b9\u00b3\u00b2\u25a0\u00a0';
function decodificarNome(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return Array.from(bytes, (b) => (b < 128 ? String.fromCharCode(b) : CP850[b - 128])).join('');
  }
}

/** Uniformiza o caminho; devolve null se tentar sair da pasta do repositório. */
function limparCaminho(nome) {
  const partes = nome.replace(/\\/g, '/').normalize('NFC').split('/').filter((p) => p && p !== '.');
  return partes.length && !partes.includes('..') ? partes.join('/') : null;
}

/** Soma de verificação CRC-32, para detetar ficheiros danificados dentro do ZIP. */
const TABELA_CRC = Int32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1;
  return n;
});
function crc32(bytes) {
  let c = -1;
  for (let i = 0; i < bytes.length; i++) c = TABELA_CRC[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return ~c;
}

/** SHA-1 tal como o Git o calcula. Igual ao do repositório = ficheiro sem alterações. */
async function shaGit(bytes) {
  const cabecalho = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const tudo = new Uint8Array(cabecalho.length + bytes.length);
  tudo.set(cabecalho);
  tudo.set(bytes, cabecalho.length);
  const resumo = new Uint8Array(await crypto.subtle.digest('SHA-1', tudo));
  return Array.from(resumo, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Descomprime um ficheiro e confirma que está intacto. */
async function extrair(ficheiro) {
  let bytes;
  try {
    bytes = await ficheiro.entrada.async('uint8array');
  } catch (erro) {
    throw new ErroApp(`O ficheiro «${ficheiro.original}» está danificado dentro do ZIP (${erro.message}). Nada foi enviado.`);
  }
  // O JSZip guarda aqui o CRC declarado no ZIP (campo interno da versão 3.10.1)
  const esperado = ficheiro.entrada._data?.crc32;
  if (Number.isInteger(esperado) && (esperado | 0) !== crc32(bytes)) {
    throw new ErroApp(`O ficheiro «${ficheiro.original}» está danificado dentro do ZIP. Volta a criar ou a descarregar o ZIP. Nada foi enviado.`);
  }
  return bytes;
}

/** Extrai uma vez para obter o SHA e o tipo; o conteúdo não fica em memória. */
async function analisar(ficheiro) {
  if (ficheiro.sha) return;
  const bytes = await extrair(ficheiro);
  const permissoes = ficheiro.entrada.unixPermissions || 0;
  ficheiro.tamanho = bytes.length;
  if ((permissoes & 0xf000) === 0xa000) {
    ficheiro.modo = '120000'; // ligação simbólica
  } else if (permissoes & 0o100 && bytes[0] === 0x23 && bytes[1] === 0x21) {
    // Alguns ZIP marcam tudo como executável; só acreditamos se começar por "#!"
    ficheiro.modo = '100755';
  } else {
    ficheiro.modo = '100644';
  }
  ficheiro.sha = await shaGit(bytes);
}

let leituraAtual = 0; // identifica a leitura mais recente, se a pessoa trocar de ZIP a meio

async function lerZip(blob) {
  const leitura = ++leituraAtual;
  const progresso = (valor, texto) => {
    $('barraZip').value = valor;
    $('estadoZip').textContent = texto;
  };
  estado.ficheiros = [];
  estado.plano = null;
  $('erroZip').hidden = true;
  $('conteudoZip').hidden = true;
  $('progZip').hidden = false;
  $('nomeZip').textContent = `${blob.name} (${tamanhoLegivel(blob.size)})`;
  progresso(0, 'A abrir o ZIP…');
  atualizarAcao();

  try {
    if (!globalThis.JSZip) throw new ErroApp('A biblioteca de leitura de ZIP não carregou. Recarrega a página.');
    let zip;
    try {
      zip = await JSZip.loadAsync(blob, { decodeFileName: decodificarNome });
    } catch (erro) {
      if (/encrypted/i.test(erro.message)) throw new ErroApp('O ZIP está protegido por palavra-passe. Cria um sem palavra-passe.');
      if (['NotReadableError', 'NotFoundError'].includes(erro.name)) throw erro;
      if (erro instanceof RangeError) throw new ErroApp('O ZIP é grande demais para a memória deste telemóvel.');
      throw new ErroApp('Não foi possível abrir o ficheiro: não é um ZIP válido ou está corrompido.');
    }

    const porCaminho = new Map();
    for (const entrada of Object.values(zip.files)) {
      const original = limparCaminho(entrada.unsafeOriginalName || entrada.name);
      if (entrada.dir || /[\\/]$/.test(entrada.name)) continue; // o Git não guarda pastas vazias
      if (!original) throw new ErroApp(`O ZIP contém um caminho inválido: «${entrada.unsafeOriginalName}».`);
      const proibido = eProibido(original);
      const lixo = !proibido && eLixo(original);
      porCaminho.set(original, {
        original, entrada, lixo, proibido,
        marcado: !lixo && !proibido,
        tamanho: entrada._data?.uncompressedSize ?? 0, // confirmado depois da extração
        sha: null, modo: null
      });
    }
    const ficheiros = [...porCaminho.values()].sort((a, b) =>
      (a.lixo || a.proibido) - (b.lixo || b.proibido) || a.original.localeCompare(b.original, 'pt'));
    const uteis = ficheiros.filter((f) => f.marcado);
    if (!ficheiros.length) throw new ErroApp('O ZIP não tem ficheiros.');

    // O lixo só é extraído se a pessoa o marcar: node_modules pode ter milhares de ficheiros
    for (const [i, f] of uteis.entries()) {
      progresso(i / uteis.length, `A extrair ${i + 1}/${uteis.length}: ${f.original}`);
      if (f.tamanho > LIMITE_FICHEIRO) continue;
      await analisar(f);
      if (i % 20 === 0) await respirar();
      if (leitura !== leituraAtual) return;
    }
    if (leitura !== leituraAtual) return;

    estado.ficheiros = ficheiros;
    estado.raiz = detetarRaiz(uteis);
    estado.limiteLista = 200;
    prepararOpcoes();
    desenharFicheiros();
    $('progZip').hidden = true;
    $('conteudoZip').hidden = false;
  } catch (erro) {
    if (leitura !== leituraAtual) return;
    $('progZip').hidden = true;
    $('erroZip').textContent = explicarErro(erro);
    $('erroZip').hidden = false;
  }
  atualizarAcao();
}

/** Se todos os ficheiros úteis estiverem numa só pasta, devolve "pasta/". */
function detetarRaiz(ficheiros) {
  const primeira = ficheiros[0]?.original.split('/')[0];
  // Pastas como .github são conteúdo do projeto, nunca a raiz dele
  if (!primeira || primeira.startsWith('.')) return '';
  return ficheiros.every((f) => f.original.startsWith(primeira + '/')) ? primeira + '/' : '';
}

/** Caminho final no repositório, já sem a pasta raiz se a opção estiver ativa. */
function destino(ficheiro) {
  const { raiz } = estado;
  return raiz && $('removerRaiz').checked && ficheiro.original.startsWith(raiz)
    ? ficheiro.original.slice(raiz.length)
    : ficheiro.original;
}

function prepararOpcoes() {
  $('removerRaiz').checked = true;
  $('linhaRaiz').hidden = !estado.raiz;
  $('textoRaiz').textContent = `Remover a pasta raiz «${estado.raiz}» dos caminhos`;
  const lixo = estado.ficheiros.filter((f) => f.lixo).length;
  $('ignorarLixo').checked = true;
  $('linhaLixo').hidden = !lixo;
  $('textoLixo').textContent = `Ignorar lixo como .DS_Store, __MACOSX/ e node_modules/ (${nFicheiros(lixo)})`;
}

function desenharFicheiros() {
  const { ficheiros, limiteLista } = estado;
  $('listaFicheiros').replaceChildren(...ficheiros.slice(0, limiteLista).map((f) => {
    const caixa = el('input', { type: 'checkbox', checked: f.marcado, disabled: f.proibido });
    const linha = el('label', { className: f.marcado ? '' : 'fora' }, caixa,
      el('span', { className: 'caminho', textContent: destino(f) }),
      el('span', { className: 'tamanho', textContent: tamanhoLegivel(f.tamanho) }));
    caixa.onchange = () => {
      f.marcado = caixa.checked;
      linha.className = f.marcado ? '' : 'fora';
      contar();
    };
    return el('li', {}, linha);
  }));
  const faltam = ficheiros.length - limiteLista;
  $('btnMais').hidden = faltam <= 0;
  $('btnMais').textContent = `Mostrar mais ${Math.min(faltam, 500)} de ${faltam}`;
  contar();
}

function contar() {
  const marcados = estado.ficheiros.filter((f) => f.marcado);
  const total = marcados.reduce((soma, f) => soma + f.tamanho, 0);
  $('contagem').textContent = `${marcados.length} de ${nFicheiros(estado.ficheiros.length)}, ${tamanhoLegivel(total)}`;
  atualizarAcao();
}

function marcarTodos(valor) {
  for (const f of estado.ficheiros) {
    if (!f.proibido && !(f.lixo && $('ignorarLixo').checked)) f.marcado = valor;
  }
  desenharFicheiros();
}

/* ===================================================================== */
/* 6. Comparação com o repositório                                        */
/* ===================================================================== */

/**
 * Lê a árvore da branch. Devolve Map(caminho -> {mode, type, sha}).
 * Em repositórios enormes a API corta a listagem ("truncated"); nesse caso
 * lemos apenas as pastas que o ZIP toca e não permitimos apagar ficheiros.
 */
async function lerArvore(repo, treeSha, caminhos, sinal) {
  const mapa = new Map();
  const { dados } = await api('GET', `${urlRepo(repo)}/git/trees/${treeSha}?recursive=1`, { sinal });
  if (!dados.truncated) {
    for (const e of dados.tree) mapa.set(e.path, e);
    return { mapa, completa: true };
  }
  const pastas = new Set(['']);
  for (const c of caminhos) {
    const partes = c.split('/');
    for (let i = 1; i < partes.length; i++) pastas.add(partes.slice(0, i).join('/'));
  }
  // Ordenadas, as pastas-mãe aparecem sempre antes das subpastas
  for (const pasta of [...pastas].sort()) {
    const sha = pasta ? mapa.get(pasta)?.type === 'tree' && mapa.get(pasta).sha : treeSha;
    if (!sha) continue; // pasta nova
    const nivel = await api('GET', `${urlRepo(repo)}/git/trees/${sha}`, { sinal });
    if (nivel.dados.truncated) throw new ErroApp(`A pasta «${pasta || '/'}» tem ficheiros a mais para a API do GitHub.`);
    for (const e of nivel.dados.tree) {
      const caminho = pasta ? `${pasta}/${e.path}` : e.path;
      mapa.set(caminho, { ...e, path: caminho });
    }
  }
  return { mapa, completa: false };
}

/** Impede que um ficheiro substitua uma pasta inteira, ou o contrário. */
function verificarConflitos(entradas, mapa) {
  const novos = new Set(entradas.map((e) => e.path));
  for (const caminho of novos) {
    if (['tree', 'commit'].includes(mapa.get(caminho)?.type)) {
      throw new ErroApp(`«${caminho}» é um ficheiro no ZIP, mas no repositório é uma pasta ou submódulo. Desmarca-o ou resolve isso primeiro no GitHub.`);
    }
    const partes = caminho.split('/');
    for (let i = 1; i < partes.length; i++) {
      const pai = partes.slice(0, i).join('/');
      if (novos.has(pai) || (mapa.has(pai) && mapa.get(pai).type !== 'tree')) {
        throw new ErroApp(`«${pai}» é uma pasta no ZIP, mas também existe como ficheiro ou submódulo. Desmarca o que está dentro dela ou resolve isso primeiro no GitHub.`);
      }
    }
  }
}

/** Compara o ZIP com a branch, sem alterar nada no GitHub. */
async function criarPlano(sinal, aoProgredir) {
  const repo = estado.repo;
  const branch = $('branch').value;
  const apagar = $('apagar').checked;
  const marcados = estado.ficheiros.filter((f) => f.marcado);

  const grande = marcados.find((f) => f.tamanho > LIMITE_FICHEIRO);
  if (grande) throw new ErroApp(`«${destino(grande)}» tem ${tamanhoLegivel(grande.tamanho)}. O GitHub não aceita ficheiros acima de 100 MB; desmarca-o para continuar.`);
  // Só faltam os ficheiros de lixo que a pessoa marcou à mão
  for (const f of marcados) { await analisar(f); sinal.throwIfAborted(); }

  aoProgredir(0.3, 'A ler o estado da branch…');
  let commitAtual = null;
  try {
    const ref = await api('GET', `${urlRepo(repo)}/git/ref/heads/${codificar(branch)}`, { sinal });
    commitAtual = ref.dados.object.sha;
  } catch (erro) {
    if (erro.status !== 409) throw erro; // 409 = repositório sem commits
  }

  let treeAtual = null;
  let mapa = new Map();
  let completa = true;
  if (commitAtual) {
    const commit = await api('GET', `${urlRepo(repo)}/git/commits/${commitAtual}`, { sinal });
    treeAtual = commit.dados.tree.sha;
    aoProgredir(0.6, 'A comparar ficheiros…');
    ({ mapa, completa } = await lerArvore(repo, treeAtual, marcados.map(destino), sinal));
  }

  const entradas = marcados.map((f) => {
    const existente = mapa.get(destino(f));
    // Mantém o modo que já está no repositório (scripts executáveis, por exemplo),
    // porque muitos ZIP não guardam essa informação.
    const modo = f.modo === '100644' && existente?.mode === '100755' ? '100755' : f.modo;
    return { path: destino(f), mode: modo, sha: f.sha, ficheiro: f, existente };
  });
  verificarConflitos(entradas, mapa);

  const novos = entradas.filter((e) => !e.existente);
  const alterados = entradas.filter((e) => e.existente && (e.existente.sha !== e.sha || e.existente.mode !== e.mode));

  let apagados = [];
  if (apagar) {
    if (!completa) throw new ErroApp('Este repositório é grande demais para o GitHub devolver a lista completa de ficheiros. Por segurança, desativa a opção de apagar e envia só as atualizações.');
    // Conta TUDO o que está no ZIP, mesmo o que foi desmarcado ou ignorado:
    // não enviar um ficheiro não é o mesmo que pedir para o apagar.
    const noZip = new Set(estado.ficheiros.map(destino));
    const temSubmodulos = [...mapa.values()].some((e) => e.type === 'commit');
    apagados = [...mapa.values()]
      .filter((e) => e.type === 'blob' && !noZip.has(e.path) && !(temSubmodulos && e.path === '.gitmodules'))
      .map((e) => e.path);
  }

  return {
    repo, branch, commitAtual, treeAtual, novos, alterados, apagados,
    iguais: entradas.length - novos.length - alterados.length,
    // A pasta raiz foi removida, mas o repositório tem uma com o mesmo nome?
    raizSuspeita: Boolean(estado.raiz && $('removerRaiz').checked && mapa.get(estado.raiz.slice(0, -1))?.type === 'tree'),
    workflows: [...novos, ...alterados].some((e) => eWorkflow(e.path)) || apagados.some(eWorkflow)
  };
}

/* ===================================================================== */
/* 7. Envio do commit                                                     */
/* ===================================================================== */

/** Converte bytes em Base64, a única forma segura de enviar ficheiros binários em JSON. */
function paraBase64(bytes) {
  return new Promise((resolver, rejeitar) => {
    const leitor = new FileReader();
    leitor.onload = () => resolver(leitor.result.slice(leitor.result.indexOf(',') + 1));
    leitor.onerror = () => rejeitar(leitor.error);
    if (bytes.length) leitor.readAsDataURL(new Blob([bytes]));
    else resolver('');
  });
}

/**
 * Trava de ritmo: o GitHub aceita cerca de 80 criações de conteúdo por minuto.
 * Ficamos nas 70 e esperamos quando a janela de 60 segundos enche.
 */
const criacoes = [];
async function respeitarRitmo(sinal, aoEsperar) {
  for (;;) {
    const agora = Date.now();
    while (criacoes.length && agora - criacoes[0] >= 60000) criacoes.shift();
    if (criacoes.length < 70) { criacoes.push(agora); return; }
    aoEsperar(Math.ceil((60000 - (agora - criacoes[0])) / 1000));
    await esperar(1000, sinal);
  }
}

/** Envia o plano. Devolve { sha, commits }. */
async function enviar(plano, mensagem, sinal, aoProgredir) {
  const { repo, branch } = plano;
  const base = urlRepo(repo);
  const chave = (sha) => `${repo.full_name}:${sha}`;
  let entradas = [...plano.novos, ...plano.alterados];
  let { commitAtual, treeAtual } = plano;
  let commits = 1;

  // Peso de cada passo na barra: bytes a enviar mais um custo fixo por pedido
  const CUSTO = 20000;
  const porEnviar = new Map(); // o mesmo conteúdo em dois caminhos só segue uma vez
  for (const e of entradas) if (!blobsEnviados.has(chave(e.sha))) porEnviar.set(e.sha, e);
  const pesoTotal = [...porEnviar.values()].reduce((s, e) => s + e.ficheiro.tamanho + CUSTO, 0) + 3 * CUSTO;
  let pesoFeito = 0;
  const avancar = (peso) => { pesoFeito += peso; aoProgredir(pesoFeito / pesoTotal); };
  const espera = (s) => aoProgredir(pesoFeito / pesoTotal, `Pausa pedida pelo GitHub, retoma em ${s} s…`, true);
  const criar = async (caminho, corpo) => {
    await respeitarRitmo(sinal, espera);
    return (await api('POST', base + caminho, { corpo, sinal, aoEsperar: espera })).dados;
  };

  // Repositório vazio: a Git Data API ainda não funciona. O primeiro ficheiro
  // entra pela Contents API, que cria a branch, e o resto segue no commit seguinte.
  if (!commitAtual) {
    const inicial = [...entradas].sort((a, b) =>
      eWorkflow(a.path) - eWorkflow(b.path) || (a.mode !== '100644') - (b.mode !== '100644') || a.ficheiro.tamanho - b.ficheiro.tamanho)[0];
    aoProgredir(0, `A inicializar o repositório com ${inicial.path}…`);
    const { dados } = await api('PUT', `${base}/contents/${codificar(inicial.path)}`, {
      sinal, repetir: false,
      corpo: { message: mensagem, content: await paraBase64(await extrair(inicial.ficheiro)) }
    });
    blobsEnviados.add(chave(inicial.sha));
    if (porEnviar.delete(inicial.sha)) avancar(inicial.ficheiro.tamanho + CUSTO);
    commitAtual = dados.commit.sha;
    treeAtual = dados.commit.tree.sha;
    if (inicial.mode === '100644') entradas = entradas.filter((e) => e !== inicial);
    if (!entradas.length) return { sha: commitAtual, commits };
    commits = 2;
  }

  // Passo 1: um blob por cada conteúdo novo
  let n = 0;
  for (const e of porEnviar.values()) {
    const texto = `A criar blob ${++n}/${porEnviar.size}: ${e.path}`;
    aoProgredir(pesoFeito / pesoTotal, texto);
    const content = await paraBase64(await extrair(e.ficheiro));
    const blob = await criar('/git/blobs', { content, encoding: 'base64' });
    if (blob.sha !== e.sha) throw new ErroApp(`O GitHub recebeu «${e.path}» com conteúdo diferente. O envio parou e a branch não foi alterada.`);
    blobsEnviados.add(chave(e.sha));
    avancar(e.ficheiro.tamanho + CUSTO);
  }

  // Passo 2: a nova árvore parte da atual; sha null significa apagar
  aoProgredir(pesoFeito / pesoTotal, 'A criar a árvore de ficheiros…');
  const tree = await criar('/git/trees', {
    base_tree: treeAtual,
    tree: [
      ...entradas.map(({ path, mode, sha }) => ({ path, mode, type: 'blob', sha })),
      ...plano.apagados.map((path) => ({ path, mode: '100644', type: 'blob', sha: null }))
    ]
  });
  avancar(CUSTO);

  // Passo 3: o commit, com o estado comparado como pai
  aoProgredir(pesoFeito / pesoTotal, 'A criar o commit…');
  const commit = await criar('/git/commits', { message: mensagem, tree: tree.sha, parents: [commitAtual] });
  avancar(CUSTO);

  // Passo 4: a branch passa a apontar para o commit. A partir daqui não há cancelamento.
  sinal.throwIfAborted();
  estado.semRetorno = true;
  aoProgredir(pesoFeito / pesoTotal, `A atualizar a branch ${branch}…`);
  try {
    // force: false impede que se apague trabalho feito entretanto por outra via
    await api('PATCH', `${base}/git/refs/heads/${codificar(branch)}`, { corpo: { sha: commit.sha, force: false }, repetir: false });
  } catch (erro) {
    if (erro instanceof ErroApi && erro.status < 500) {
      if (/fast.?forward/i.test(erro.textoCompleto)) {
        throw new ErroApp('A branch recebeu outro commit enquanto enviavas. Nada foi alterado. Volta a rever as alterações para comparar com a versão mais recente.');
      }
      throw erro;
    }
    // A resposta perdeu-se: pergunta ao GitHub se a branch chegou a mudar
    let atual;
    try {
      atual = (await api('GET', `${base}/git/ref/heads/${codificar(branch)}`)).dados.object.sha;
    } catch {
      throw new ErroApp('A ligação falhou no último passo e não foi possível confirmar se o commit entrou. Quando tiveres rede, revê as alterações outra vez: se o commit entrou, não haverá nada para enviar.');
    }
    if (atual !== commit.sha) throw erro;
  }
  avancar(CUSTO);
  return { sha: commit.sha, commits };
}

/* ===================================================================== */
/* 8. Painel e arranque                                                   */
/* ===================================================================== */

const mensagemPadrao = () => `Atualização via ZIP - ${new Date().toLocaleString('pt-PT', { dateStyle: 'short', timeStyle: 'short' })}`;

function atualizarAcao() {
  const temFicheiros = estado.ficheiros.length > 0;
  const pronto = estado.repo && !$('branch').disabled;
  $('secZip').hidden = !estado.token || (!pronto && !temFicheiros);
  $('secCommit').hidden = !estado.token || !temFicheiros;
  $('barraAcao').hidden = $('secCommit').hidden;
  $('btnRever').disabled = !pronto || !estado.ficheiros.some((f) => f.marcado);
}

/** Mostra uma das fases do painel: 'revisao', 'envio', 'sucesso' ou 'falha'. */
function fasePainel(fase, titulo, texto = '') {
  $('painel').className = fase;
  $('tituloPainel').textContent = titulo;
  $('textoPainel').textContent = texto;
  $('textoPainel').hidden = !texto;
  $('zonaRevisao').hidden = fase !== 'revisao';
  $('zonaEnvio').hidden = fase !== 'envio' && !(fase === 'falha' && $('registo').childElementCount);
  $('btnConfirmar').hidden = fase !== 'revisao';
  $('linkCommit').hidden = fase !== 'sucesso';
  $('btnFechar').textContent = { envio: 'Cancelar', sucesso: 'Concluir' }[fase] || 'Voltar';
  $('btnFechar').disabled = false;
  if (!$('painel').open) $('painel').showModal();
  $('painel').scrollTop = 0;
}

/** Atualiza a barra e o registo. Texto passageiro (contagens) não vai para o registo. */
function progressoEnvio(valor, texto, passageiro = false) {
  $('barraEnvio').value = valor;
  if (!texto) return;
  $('estadoEnvio').textContent = texto;
  if (!passageiro) $('registo').append(el('li', { textContent: texto }));
}

function iniciarOperacao() {
  estado.operacao = new AbortController();
  estado.semRetorno = false;
  $('registo').replaceChildren();
  $('estadoEnvio').textContent = '';
  $('barraEnvio').value = 0;
  return estado.operacao.signal;
}

async function rever() {
  const sinal = iniciarOperacao();
  fasePainel('envio', 'A comparar com o GitHub');
  try {
    const plano = await criarPlano(sinal, progressoEnvio);
    sinal.throwIfAborted();
    estado.plano = plano;
    mostrarRevisao(plano);
  } catch (erro) {
    if (erro.name === 'AbortError') $('painel').close();
    else fasePainel('falha', 'Não foi possível comparar', explicarErro(erro));
  } finally {
    estado.operacao = null;
  }
}

function mostrarRevisao(plano) {
  const { novos, alterados, apagados, iguais } = plano;
  const total = novos.length + alterados.length + apagados.length;
  if (!total) {
    $('registo').replaceChildren();
    fasePainel('revisao', 'Nada para enviar', `Os ficheiros marcados já estão iguais em ${plano.repo.full_name}, na branch ${plano.branch}.`);
    $('avisosRevisao').replaceChildren();
    $('gruposRevisao').replaceChildren();
    $('linhaConfirmar').hidden = true;
    $('btnConfirmar').hidden = true;
    return;
  }

  const avisos = [];
  if (plano.raizSuspeita) avisos.push(`O repositório já tem uma pasta «${estado.raiz}». Se o ZIP é só dessa pasta, volta atrás e desativa «Remover a pasta raiz».`);
  if (!plano.commitAtual) avisos.push('O repositório está vazio. O GitHub obriga a criá-lo com um primeiro ficheiro, por isso este envio pode ficar com dois commits. Os seguintes terão só um.');
  if (plano.workflows && estado.scopes && !estado.scopes.includes('workflow')) avisos.push('Há alterações em .github/workflows/ e o teu token não tem o scope «workflow». O GitHub deve recusar o envio.');
  const segredos = [...novos, ...alterados].map((e) => e.path).filter((c) => /(^|\/)\.env(\.(?!example|sample|template)[^/]*)?$|\.(pem|key|keystore|jks|p12)$/i.test(c));
  if (segredos.length) avisos.push(`Estes ficheiros costumam ter chaves ou palavras-passe${plano.repo.private ? '' : ' e o repositório é público'}: ${segredos.slice(0, 5).join(', ')}`);
  const pedidos = new Set([...novos, ...alterados].map((e) => e.sha)).size;
  if (pedidos > 450) avisos.push(`São ${nFicheiros(pedidos)} para enviar e o GitHub aceita cerca de 500 por hora. O envio vai ser lento e pode parar a meio. Se parar, espera e repete sem fechar a app.`);
  else if (pedidos > 65) avisos.push(`O GitHub limita o ritmo de envio, por isso conta com cerca de ${plural(Math.ceil(pedidos / 70), 'minuto', 'minutos')}. Mantém a app aberta.`);
  $('avisosRevisao').replaceChildren(...avisos.map((t) => el('p', { className: 'aviso atencao', textContent: t })));

  const grupo = (titulo, caminhos, classe = '') => {
    if (!caminhos.length) return [];
    const lista = el('ul', {}, ...caminhos.slice(0, 1000).map((c) => el('li', { textContent: c })));
    if (caminhos.length > 1000) lista.append(el('li', { textContent: `e mais ${caminhos.length - 1000}` }));
    return [el('details', { className: classe, open: classe === 'apagados' }, el('summary', { textContent: titulo }), lista)];
  };
  $('gruposRevisao').replaceChildren(
    ...grupo(`${nFicheiros(apagados.length)} a apagar`, apagados, 'apagados'),
    ...grupo(plural(novos.length, 'ficheiro novo', 'ficheiros novos'), novos.map((e) => e.path)),
    ...grupo(plural(alterados.length, 'ficheiro alterado', 'ficheiros alterados'), alterados.map((e) => e.path))
  );

  $('linhaConfirmar').hidden = !apagados.length;
  $('confirmarApagar').checked = false;
  $('textoConfirmar').textContent = `Confirmo que quero apagar ${nFicheiros(apagados.length)} do repositório`;
  fasePainel('revisao', 'Rever alterações',
    `${plano.repo.full_name}, branch ${plano.branch}` + (iguais ? `\n${nFicheiros(iguais)} sem alterações, não ${iguais === 1 ? 'é enviado' : 'são enviados'}.` : ''));
  $('btnConfirmar').textContent = 'Enviar commit';
  $('btnConfirmar').disabled = apagados.length > 0;
}

async function confirmarEnvio() {
  const plano = estado.plano;
  if (!plano || estado.operacao) return;
  estado.plano = null; // cada comparação serve para um único envio
  const mensagem = $('mensagem').value.trim() || mensagemPadrao();
  const sinal = iniciarOperacao();
  fasePainel('envio', 'A enviar para o GitHub');

  // Evita que o ecrã se apague a meio (nem todos os navegadores suportam)
  let ecra = null;
  const manterEcra = async () => {
    if (document.visibilityState !== 'visible') return;
    try { ecra = await navigator.wakeLock?.request('screen'); } catch { /* opcional */ }
  };
  await manterEcra();
  document.addEventListener('visibilitychange', manterEcra);

  try {
    const { sha, commits } = await enviar(plano, mensagem, sinal, (valor, texto, passageiro) => {
      if (estado.semRetorno) $('btnFechar').disabled = true;
      progressoEnvio(valor, texto, passageiro);
    });
    $('linkCommit').href = `https://github.com/${codificar(plano.repo.full_name)}/commit/${sha}`;
    const partes = [];
    if (plano.novos.length) partes.push(plural(plano.novos.length, 'novo', 'novos'));
    if (plano.alterados.length) partes.push(plural(plano.alterados.length, 'alterado', 'alterados'));
    if (plano.apagados.length) partes.push(plural(plano.apagados.length, 'apagado', 'apagados'));
    fasePainel('sucesso', 'Commit enviado',
      `${partes.join(', ')} em ${plano.repo.full_name}, branch ${plano.branch}.` +
      (commits === 2 ? '\nComo o repositório estava vazio, ficaram dois commits.' : ''));
    reporDepoisDoEnvio();
  } catch (erro) {
    if (erro.name === 'AbortError') {
      fasePainel('falha', 'Envio cancelado', plano.commitAtual
        ? 'A branch não foi alterada.'
        : 'O repositório estava vazio e pode já ter recebido o primeiro ficheiro. Revê as alterações para enviar o resto.');
    } else {
      fasePainel('falha', 'O envio falhou', explicarErro(erro, { workflows: plano.workflows }));
    }
  } finally {
    estado.operacao = null;
    estado.semRetorno = false;
    document.removeEventListener('visibilitychange', manterEcra);
    ecra?.release().catch(() => {});
  }
}

/** Volta ao ponto de partida, pronto para o próximo ZIP no mesmo destino. */
function reporDepoisDoEnvio() {
  leituraAtual++;
  estado.ficheiros = [];
  estado.raiz = '';
  estado.mensagemEditada = false;
  $('zip').value = '';
  $('nomeZip').textContent = 'Escolher ficheiro .zip';
  $('conteudoZip').hidden = true;
  $('listaFicheiros').replaceChildren();
  $('mensagem').value = mensagemPadrao();
  // Apagar é sempre uma escolha consciente, por isso nunca fica ligada
  $('apagar').checked = false;
  $('notaApagar').hidden = true;
  atualizarAcao();
}

function fecharPainel() {
  if (!estado.operacao) $('painel').close();
  else if (!estado.semRetorno) estado.operacao.abort();
}

function ligarEventos() {
  $('formToken').addEventListener('submit', (e) => {
    e.preventDefault();
    const token = $('token').value.trim();
    // Os cabeçalhos HTTP só aceitam estes caracteres; apanha também colagens erradas
    if (!/^[\w.-]+$/.test(token)) return mostrarErroGeral(token ? 'O token tem caracteres inválidos. Copia-o outra vez.' : 'Cola primeiro o teu token.');
    entrar(token, $('guardarToken').checked);
  });
  $('btnVer').onclick = () => {
    const mostrar = $('token').type === 'password';
    $('token').type = mostrar ? 'text' : 'password';
    $('btnVer').textContent = mostrar ? 'Ocultar' : 'Ver';
    $('btnVer').setAttribute('aria-pressed', mostrar);
  };
  $('btnLimparToken').onclick = limparToken;

  $('pesquisa').oninput = desenharRepos;
  $('btnMudarRepo').onclick = mudarRepo;
  $('branch').onchange = lembrarDestino;

  $('zip').onchange = () => { if ($('zip').files[0]) lerZip($('zip').files[0]); };
  // Num computador também dá para largar o ficheiro
  $('largarZip').ondragover = (e) => e.preventDefault();
  $('largarZip').ondrop = (e) => {
    e.preventDefault();
    if (e.dataTransfer.files[0]) lerZip(e.dataTransfer.files[0]);
  };
  $('removerRaiz').onchange = desenharFicheiros;
  $('ignorarLixo').onchange = () => {
    for (const f of estado.ficheiros) if (f.lixo) f.marcado = !$('ignorarLixo').checked;
    desenharFicheiros();
  };
  $('btnTodos').onclick = () => marcarTodos(true);
  $('btnNenhum').onclick = () => marcarTodos(false);
  $('btnMais').onclick = () => { estado.limiteLista += 500; desenharFicheiros(); };

  $('mensagem').oninput = () => { estado.mensagemEditada = $('mensagem').value.trim() !== ''; };
  $('apagar').onchange = () => { $('notaApagar').hidden = !$('apagar').checked; };
  $('btnRever').onclick = () => {
    if (!estado.mensagemEditada) $('mensagem').value = mensagemPadrao(); // hora atual
    rever();
  };
  $('confirmarApagar').onchange = () => { $('btnConfirmar').disabled = !$('confirmarApagar').checked; };
  $('btnConfirmar').onclick = confirmarEnvio;
  $('btnFechar').onclick = fecharPainel;

  // O gesto de recuar do Android fecha o painel; a meio de um envio volta a abri-lo
  $('painel').addEventListener('cancel', (e) => { if (estado.operacao) e.preventDefault(); });
  $('painel').addEventListener('close', () => { if (estado.operacao) $('painel').showModal(); });
  window.addEventListener('beforeunload', (e) => { if (estado.operacao) e.preventDefault(); });

  // Instalação: o Chrome avisa quando é possível. No iPhone faz-se pelo menu Partilhar.
  let pedidoInstalar = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    pedidoInstalar = e;
    $('btnInstalar').hidden = false;
  });
  $('btnInstalar').onclick = () => {
    pedidoInstalar?.prompt();
    pedidoInstalar = null;
    $('btnInstalar').hidden = true;
  };
  window.addEventListener('appinstalled', () => { $('btnInstalar').hidden = true; });
}

function arrancar() {
  ligarEventos();
  $('mensagem').value = mensagemPadrao();
  if (!globalThis.crypto?.subtle) {
    mostrarErroGeral('Abre a app por HTTPS (por exemplo, no GitHub Pages). Sem isso, o navegador não permite calcular as assinaturas dos ficheiros.');
    return;
  }
  navigator.serviceWorker?.register('sw.js').catch(() => { /* a app funciona na mesma, só não abre sem rede */ });
  const guardado = arquivo.ler('token');
  if (guardado) {
    $('guardarToken').checked = true;
    entrar(guardado, true);
  }
}

arrancar();
