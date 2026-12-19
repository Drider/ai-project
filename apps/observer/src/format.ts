export function formatListSection(title:string,items:string[],empty='нет данных') {
  return `${title}\n${items.length?items.map(item=>`• ${item}`).join('\n'):`• ${empty}`}`
}
