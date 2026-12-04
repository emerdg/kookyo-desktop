<p align="center">
  <img src="build/icon.png" alt="" width="96" height="96">
</p>

<h1 align="center">Kookyö para desktop</h1>

<p align="center">
  Salas para assistir e compartilhar telas com amigos, com conexão direta entre os participantes.<br>
  App para Windows e Linux de <a href="https://kookyo.online">kookyo.online</a>.
</p>

<p align="center">
  <a href="https://github.com/emerdg/kookyo-desktop/releases/latest"><b>Baixar a versão mais recente</b></a>
  ·
  <a href="https://kookyo.online">Usar no navegador</a>
</p>

![Tela de entrada do Kookyö](docs/kookyo.png)

> O Kookyö se chamava **Discórdia**. Se você já tinha o app antigo instalado, a versão nova substitui a anterior.

## O que é

O Kookyö é um app de salas para assistir junto. Cada pessoa pode compartilhar a própria tela ou uma janela, conversar no chat e ouvir a Rádio da sala ao mesmo tempo que os outros.

A transmissão vai direto de um participante para o outro (WebRTC P2P), sem passar por um servidor de vídeo. O servidor só ajuda as pessoas a se encontrarem e guarda a conta e as salas.

Este repositório é o **app desktop**. Ele abre o Kookyö numa janela própria e acrescenta o que o navegador não faz bem:

- **Seletor de telas e janelas** próprio, com miniaturas, para escolher o que compartilhar.
- **Áudio do computador** junto com a tela no Windows (no Linux o sistema ainda não oferece esse recurso ao app).
- **Login com Google pelo navegador do sistema**, que é o caminho aceito pelo Google para apps desktop.
- **Página offline**, que tenta reconectar sozinha quando a internet volta.
- **Backup local** do perfil e das salas recentes deste computador.

## Download

Na [página de releases](https://github.com/emerdg/kookyo-desktop/releases/latest):

| Sistema | Arquivo | Como instalar |
| --- | --- | --- |
| Windows 10/11 | `kookyo-desktop-<versão>-win-x64.exe` | Abra o instalador e siga as etapas. |
| Linux (qualquer distro) | `kookyo-desktop-<versão>-linux-x86_64.AppImage` | `chmod +x` no arquivo e abra. |
| Debian, Ubuntu, Mint | `kookyo-desktop-<versão>-linux-amd64.deb` | `sudo apt install ./kookyo-desktop-*.deb` |
| Fedora, openSUSE | `kookyo-desktop-<versão>-linux-x86_64.rpm` | `sudo dnf install ./kookyo-desktop-*.rpm` |

O instalador do Windows ainda não é assinado digitalmente. Se o SmartScreen avisar, clique em **Mais informações → Executar assim mesmo**.

No Windows, o instalador cria uma regra no Firewall para o app aceitar conexões diretas dos outros participantes. A regra é removida ao desinstalar.

## Privacidade

- As conexões são diretas entre os participantes. Por isso, quem está na mesma sala pode ver o seu endereço IP público. Entre em salas com pessoas em quem você confia.
- O conteúdo da transmissão é criptografado em trânsito pelo WebRTC.
- O app só abre o site do Kookyö. Links externos abrem no navegador do sistema.
- Câmera, microfone e captura de tela só são liberados para o próprio Kookyö, e a captura sempre passa pelo seletor.

Os termos completos ficam no próprio app, em **Termos de uso**.

## Problemas comuns

**A tela fica preta ou o app não abre no Linux.** Abra com a aceleração de vídeo desligada:

```bash
DISCORDIA_DISABLE_GPU=1 ./kookyo-desktop-*.AppImage
```

**O AppImage não abre.** Algumas distros precisam do pacote `libfuse2` (no Ubuntu: `sudo apt install libfuse2`).

**Consigo transmitir, mas não assisto (ou o contrário).** Algumas redes bloqueiam conexões diretas. Tente outra rede para confirmar e mande o diagnóstico da sala para o suporte.

## Para desenvolvedores

Requer Node.js 22 ou mais novo.

```bash
npm ci
npm run dev          # compila e abre o app
npm run dist:linux   # gera AppImage, .deb e .rpm em dist/
npm run dist:win     # gera o instalador .exe em dist/
```

Por padrão o app abre `https://kookyo.online`. A variável `APP_URL` só aceita os endereços do Kookyö listados em `src/security.ts` (site oficial e prévias de teste).

Ao criar uma tag `v*`, o GitHub Actions compila os pacotes de Windows e Linux e publica a release com os arquivos.

Estrutura:

- `src/main.ts`: janela, permissões, seletor de captura, navegação e IPC.
- `src/preload.ts`: ponte mínima e isolada entre o site e o app.
- `src/oauth.ts`: login Google pelo navegador do sistema, com retorno local de uso único.
- `src/security.ts`: listas de origens permitidas e validação do backup local.
- `src/picker.html`: seletor de telas e janelas.
- `index.html`: página offline.

O código do site fica em um repositório separado.

## Licença

[MIT](LICENSE)
