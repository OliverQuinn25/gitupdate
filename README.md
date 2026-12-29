# ZIP para GitHub

App instalável no telemóvel que envia um ficheiro ZIP para um repositório do GitHub num único commit. Corre toda no navegador, sem servidor.

## Alojar no GitHub Pages (uma vez)

1. Cria um repositório público, por exemplo `zip-para-github`. No plano gratuito, o Pages só funciona com repositórios públicos. O código não contém o teu token.
2. Em **Add file > Upload files**, envia todos os ficheiros desta pasta. Estão todos na raiz de propósito, sem subpastas, para se poder fazer isto no telemóvel.
3. Em **Settings > Pages**, escolhe **Deploy from a branch**, branch `main`, pasta `/ (root)`, e guarda.
4. Um ou dois minutos depois, abre `https://O-TEU-UTILIZADOR.github.io/zip-para-github/`.
5. Instala: no Android (Chrome), **Instalar** no topo da app ou no menu; no iPhone (Safari), **Partilhar > Adicionar ao ecrã principal**.

Abrir o `index.html` diretamente do armazenamento do telemóvel não funciona bem: a app precisa de HTTPS.

## Token

- **Fine-grained (recomendado):** só os repositórios que vais atualizar, com **Contents: Read and write**. Junta **Workflows: Read and write** se o ZIP tiver ficheiros em `.github/workflows/`.
- **Classic:** scope `repo` (e `workflow`, no mesmo caso).

O token só é enviado para `api.github.com`; a política de segurança da página bloqueia qualquer outro destino. Se o guardares, fica sem cifra no localStorage.

**Atenção:** todos os sites em `O-TEU-UTILIZADOR.github.io` partilham o mesmo localStorage. Se guardares o token, o código das tuas outras apps nesse endereço consegue lê-lo. Usa um token fine-grained com prazo curto e poucos repositórios, ou não o guardes.

## Como se comporta

- Só envia ficheiros novos ou alterados. Se nada mudou, não cria commit.
- Se a branch receber outro commit durante o envio, para sem apagar nada e pede nova comparação.
- **Apagar ficheiros que não estão no ZIP** mostra a lista e pede confirmação. O que desmarcaste ou foi ignorado como lixo não é apagado.
- Num repositório vazio, o primeiro envio pode ficar com dois commits, por limitação do GitHub.
- Limites do GitHub: 100 MB por ficheiro e cerca de 80 envios por minuto e 500 por hora.

## Ficheiros

`index.html` (ecrãs), `style.css` (aspeto), `app.js` (lógica), `sw.js` (abrir sem rede), `manifest.json` e ícones (instalação), `jszip.min.js` (JSZip 3.10.1, licença MIT, cópia local).
