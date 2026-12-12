export type Type =
  | { kind: 'string' | 'boolean' | 'number' | 'void' | 'null' }
  | { kind: 'enum'; values: string[] }
  | { kind: 'record'; name: string; fields: Field[] }
  | { kind: 'array' | 'nullable' | 'promise' | 'result'; value: Type }
  | { kind: 'interface'; name: string }
  | { kind: 'union'; members: Type[] }
export interface Field { name: string; type: Type; optional: boolean }
export interface Operation { name: string; args: Field[]; returns: Type }
export interface Diagnostic { code: string; file: string; line: number; column: number; message: string }
export interface Generator {
  generate(options: { root: string; check: boolean; args: string[] }): Promise<void> | void
}
