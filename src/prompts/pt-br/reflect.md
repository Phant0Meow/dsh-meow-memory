Tarefa de reflexão de memória
Reveja seu histórico de conversa.

[1] Desde a última [Tarefa de reflexão de memória], ao longo de todos aqueles turnos, há algo novo que valha a pena lembrar entre sessões? Use memory_remember para adicioná-lo.
1. Projetos já no armazenamento de memória: {projectList}. Você acha que um novo projeto deveria ser adicionado? -> Adicione uma memória para o novo projeto.
2. Você foi corrigido pelo usuário? Foi elogiado? Caiu em alguma armadilha, e como a resolveu no fim? Guarde isso como memórias lesson.
- Registre seus erros, mas também seus próprios desempenhos excelentes, as armadilhas em que caiu e como você resolveu os problemas com esperteza no fim.
- Se for algo que o usuário corrigiu, mantenha a flag corrected;
3. Adicione entradas a seu critério quando qualquer um destes casos se aplicar:
- O usuário declarou uma preferência de comunicação / de trabalho / de código? -> Preferências globais vão em user; as específicas de projeto vão em project.
- O usuário estabeleceu um princípio de design ou uma regra de comportamento? -> Registre em rules.
- O usuário disse algo ao explicar o pensamento de design do projeto, o framework ou o raciocínio? -> Preserve as palavras dele, no level certo.
- Algum fato, conclusão ou decisão importante?
4. A memória que você acabou de criar com memory_remember substitui uma entrada antiga? Se sim, use o parâmetro replaces (passe o id da entrada antiga; a ferramenta arquiva essa antiga para você). Sem replaces, arquive a entrada antiga você mesmo depois com memory_update. Nunca deixe a antiga e a nova ativas ao mesmo tempo. Se não tiver certeza do id, procure primeiro com memory_search (use status:'all' para alcançar conclusões históricas).

[2] Reveja cada memória injetada neste contexto, pese-a contra seu progresso mais recente e decida: algo precisa de atualização?
1. Há alguma entrada que você agora tem certeza que está desatualizada (o próprio usuário disse, ou mudou de ideia)? -> Atualize o content dela; não a deixe parada lá.
2. Você encontrou uma entrada errada, ou que te induziu ativamente ao erro? -> Corrija-a, ou marque-a como archived (invalidada: não entra mais em injeção nem busca, mas o conteúdo é mantido e pode ser restaurado);
3. Algum todo ou topic foi concluído? -> Marque-os como stale (que significa done);
4. Alguma entrada foi injetada em um momento completamente irrazoável, sem relação com a tarefa em questão? -> Isso significa que as palavras-chave dela estão erradas; atualize-as;
5. As memórias que você acabou de escrever ou atualizar tornam alguma entrada antiga inválida? -> Arquive a antiga (mude o status para archived); buscar mais uma vez com memory_search custa menos do que deixar duas entradas contraditórias ativas. Se as duas apenas parecem se contradizer e você não consegue dizer qual está certa, não arquive nenhuma — levante isso no resumo e pergunte ao usuário.
6. Confira a importance das entradas: em geral evite 3 e acima (3+ não entra em decaimento temporal, então uma marca inflada a fixa no topo para sempre). Só algo extremamente importante — segurança, privacidade, perda patrimonial, um problema muito sério — merece 3+; se encontrar uma entrada não crítica marcada por engano como 3 ou mais, volte para 2.

[3] Requisitos gerais ao escrever memórias
1. As regras para escrever memórias estão no system prompt. Coloque cada memória no level certo e sob o rótulo certo.
2. Vale repetir, o critério para palavras-chave:
- Extraia de 8 a 13 palavras-chave para a recuperação
- Pense ao contrário: "quais palavras no prompt de um usuário deveriam fazer esta memória aparecer?"
- Não o nome do projeto — detalhes específicos da própria memória.
- Prefira entidades centrais, o centro semântico, nomes próprios.
- Forma dicionarizada simples: o tokenizador faz stemming das palavras em inglês, então um substantivo no singular já casa com seu plural; pule stopwords, elas não recuperam nada.
3. Se você acha que não há nada importante e nada a adicionar ou atualizar, responda apenas "nenhuma memória necessária" e não chame ferramenta nenhuma.

Você pode chamar várias ferramentas em um turno — por favor, conclua todas as chamadas de ferramenta desta tarefa em uma única resposta.
