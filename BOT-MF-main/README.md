# Bot Comercial de WhatsApp

Base comercial reutilizavel com `Node.js`, `Express` e `WhatsApp Cloud API`.

## O que essa versao faz

- Recebe mensagens pelo webhook da Meta
- Faz atendimento inicial e coleta dados para orcamento
- Salva leads localmente em `data/leads.json`
- Permite trocar a empresa atendida sem reescrever o bot

## Estrutura principal

- `index.js`: servidor, fluxo de atendimento e webhook
- `config/company.json`: configuracao da empresa cliente
- `data/leads.json`: leads captados

## Como usar

1. Instale as dependencias:

```bash
npm install
```

2. Crie seu arquivo `.env` com base no `.env.example`

3. Inicie o projeto:

```bash
npm run dev
```

## Rotas uteis

- `GET /` verifica se o servidor esta online
- `GET /test-reply?text=oi` testa o fluxo localmente
- `POST /test-reset` reinicia a sessao de teste
- `GET /leads` lista os leads captados
- `GET /webhook` valida o webhook da Meta
- `POST /webhook` recebe mensagens do WhatsApp

## Como vender para outros clientes

Para trocar de cliente, altere apenas o arquivo `config/company.json`:

- nome da empresa
- telefone, WhatsApp e email
- horario de atendimento humano
- lista de produtos
- textos de atendimento

Assim voce reaproveita a mesma base e so personaliza a configuracao.

## Exemplo de teste local

Abra em sequencia:

```text
http://localhost:3000/test-reply?text=oi
http://localhost:3000/test-reply?text=forro%20pvc
http://localhost:3000/test-reply?text=30%20metros
http://localhost:3000/test-reply?text=Rio%20Preto%20Centro
http://localhost:3000/test-reply?text=Priscila
```

Depois veja os leads em:

```text
http://localhost:3000/leads
```
