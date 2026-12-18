# Servidor Gratuito de Push (Render) — Rio Grande Conectado

Este servidor envia notificações **Web Push via Firebase Cloud Messaging (FCM)** mesmo quando o usuário está com o app/navegador **fechado**, funcionando **100% grátis** no plano **Spark** do Firebase + plano **Free** do Render (sem cartão de crédito).

## Passo a passo para colocar no ar (3 minutos)

### 1. Gerar a chave de Conta de Serviço no Firebase
1. Acesse: https://console.firebase.google.com/project/rio-grande-limpo/settings/serviceaccounts/adminsdk
2. Clique em **Gerar nova chave privada** → **Gerar chave**.
3. Vai baixar um arquivo `.json` no seu computador. **Nunca suba esse `.json` no GitHub!**

### 2. Subir a pasta `push-server` no Render (grátis)
1. Suba a pasta `push-server` para um repositório no seu GitHub (pode ser privado).
2. No [Render Dashboard](https://dashboard.render.com/), clique em **New + → Web Service**.
3. Conecte seu repositório e configure:
   - **Root Directory:** `push-server` *(ou vazio se o repo só tiver essa pasta)*
   - **Runtime:** `Node`
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** `Free`
4. Em **Environment Variables**, adicione:
   - **Key:** `FIREBASE_SERVICE_ACCOUNT`
   - **Value:** cole o conteúdo inteiro do arquivo `.json` baixado no Passo 1.
5. Clique em **Create Web Service** e aguarde aparecer `Live`. Copie a URL gerada (ex.: `https://rg-push-server.onrender.com`).

### 3. Conectar no App (1 clique)
1. Abra o **Rio Grande Conectado** → **Painel de Administração → Notificações Personalizadas**.
2. Em **URL do Servidor Push (Render)**, cole a URL do seu serviço (ex.: `https://rg-push-server.onrender.com`), clique em **Salvar Configuração** e depois em **Testar Servidor**.

### 4. Manter acordado 24/7 de graça (para Coleta Seletiva, Lagoa e INMET)
No plano Free, o Render dorme após 15 min sem tráfego. Para receber alertas automáticos (Coleta Seletiva, Lagoa e INMET) 24h por dia mesmo sem ninguém abrir o app:
- Crie um monitor gratuito em https://cron-job.org ou https://uptimerobot.com apontando para:
  `https://SUA-URL.onrender.com/tick` a cada **10 minutos** (método `GET`).

Pronto! Mesmo que o Render durma, quando um Admin enviar uma notificação pelo painel, o próprio app acorda o servidor automaticamente via `/tick`.
