# Changelog

## 0.8.1

- Corrigido: depois de uma busca no material, o servidor continuava rodando quando o Claude fechava a conexão (os workers do modelo seguravam o processo). Agora ele encerra junto.

## 0.8.0

- **Busca no material** (`moodle_index_materials`, `moodle_search_materials`): indexa PDFs, slides, Word, planilhas, páginas e descrições das atividades neste computador e busca por palavras-chave e por sentido, citando arquivo e página. O índice é atualizado só no que mudou.
- Modelo de busca multilíngue local (multilingual-e5-small, ~135 MB, baixado na primeira indexação, com hash conferido).
- `npm run eval:rag` mede a qualidade da busca com perguntas próprias.

## 0.7.1

- Corrigido: `moodle_upcoming_deadlines` devolvia o id errado (o `cmid`, em `instanceId`). Agora traz `cmid` e, separados, `assignmentId` (tarefas) e `quizId` (questionários), que são os ids que as outras ferramentas pedem.

## 0.7.0

- **Novidades** (`moodle_whats_new`): o que mudou nas disciplinas desde ontem (ou N dias). Materiais, tópicos, notas e envios aparecem em destaque, e ajustes só de configuração são resumidos.
- **Calendário** (`moodle_calendar`): agenda com prazos, abertura e fechamento de questionários e eventos das disciplinas, do grupo, pessoais e da instituição, inclusive dias passados.
- **Marcar como lido** (`moodle_mark_read`): notificações (todas ou algumas) e conversas.
- `moodle_list_notifications` agora mostra o id de cada notificação.
- Testes automáticos no GitHub (Windows, macOS e Linux).

## 0.6.0

Primeira versão pública.

- Login pelo chat (`moodle_login` / `moodle_logout`).
- Disciplinas, conteúdos, prazos, notas e notificações.
- Leitura de PDF, PPTX, DOCX, XLSX, HTML, texto e imagens; download de arquivos.
- Entrega e remoção de envios de tarefas, com prévia e confirmação.
- Fóruns e mensagens, com prévia e confirmação.
- Questionários: mostra as questões e marca só a resposta que o aluno disser.
- Extensão `.mcpb` para o Claude Desktop e pacote npm (`npx unisinos-moodle-mcp`).
