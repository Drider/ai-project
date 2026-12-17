export type InternalTokens = {
  legacy?:string
  read?:string
  ingest?:string
  settings?:string
  control?:string
}

export function internalTokenFor(path:string,method:string,tokens:InternalTokens) {
  if(path.startsWith('/internal/control/'))return tokens.control
  if(path==='/internal/events'&&method.toUpperCase()==='POST')return tokens.ingest??tokens.legacy
  if(path==='/internal/settings'&&method.toUpperCase()==='PUT')return tokens.settings??tokens.legacy
  if(method.toUpperCase()==='GET'||method.toUpperCase()==='HEAD')return tokens.read??tokens.legacy
  return undefined
}
