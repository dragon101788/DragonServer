declare module 'mammoth/mammoth.browser.min.js' {
  export interface MammothMessage {
    type: string
    message: string
  }

  export interface MammothResult {
    value: string
    messages: MammothMessage[]
  }

  export interface MammothInput {
    arrayBuffer: ArrayBuffer
  }

  export interface MammothOptions {
    styleMap?: string[]
    includeDefaultStyleMap?: boolean
    convertImage?: unknown
  }

  const mammoth: {
    convertToHtml(input: MammothInput, options?: MammothOptions): Promise<MammothResult>
  }

  export default mammoth
}
