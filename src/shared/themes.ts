import type { TerminalColorSchemeId, TerminalFontId } from './types'

export interface TerminalSchemePalette {
  id: TerminalColorSchemeId
  label: string
  background: string
  foreground: string
  cursor: string
  selectionBackground: string
  black: string
  red: string
  green: string
  yellow: string
  blue: string
  magenta: string
  cyan: string
  white: string
  brightBlack: string
  brightRed: string
  brightGreen: string
  brightYellow: string
  brightBlue: string
  brightMagenta: string
  brightCyan: string
  brightWhite: string
}

export const TERMINAL_COLOR_SCHEMES: Record<TerminalColorSchemeId, TerminalSchemePalette> = {
  HAVEN: {
    id: 'HAVEN',
    label: 'Haven',
    background: '#1A1A2E',
    foreground: '#00E676',
    cursor: '#00E676',
    selectionBackground: 'rgba(76, 175, 80, 0.35)',
    black: '#131722',
    red: '#FF5370',
    green: '#00E676',
    yellow: '#FFCB6B',
    blue: '#82AAFF',
    magenta: '#C792EA',
    cyan: '#89DDFF',
    white: '#D8DEE9',
    brightBlack: '#546E7A',
    brightRed: '#FF869A',
    brightGreen: '#69F0AE',
    brightYellow: '#FFE082',
    brightBlue: '#9CC4FF',
    brightMagenta: '#E0BBE4',
    brightCyan: '#A6F0FF',
    brightWhite: '#FFFFFF'
  },
  CLASSIC_GREEN: {
    id: 'CLASSIC_GREEN',
    label: 'Classic Green',
    background: '#000000',
    foreground: '#00FF00',
    cursor: '#00FF00',
    selectionBackground: 'rgba(0, 255, 0, 0.28)',
    black: '#000000',
    red: '#CC3333',
    green: '#00FF00',
    yellow: '#CCCC00',
    blue: '#3366FF',
    magenta: '#CC33CC',
    cyan: '#00CCCC',
    white: '#CCCCCC',
    brightBlack: '#555555',
    brightRed: '#FF5555',
    brightGreen: '#55FF55',
    brightYellow: '#FFFF55',
    brightBlue: '#5588FF',
    brightMagenta: '#FF55FF',
    brightCyan: '#55FFFF',
    brightWhite: '#FFFFFF'
  },
  LIGHT: {
    id: 'LIGHT',
    label: 'Light',
    background: '#FFFFFF',
    foreground: '#1A1A1A',
    cursor: '#2E7D32',
    selectionBackground: 'rgba(46, 125, 50, 0.22)',
    black: '#1A1A1A',
    red: '#C62828',
    green: '#2E7D32',
    yellow: '#AD6800',
    blue: '#1565C0',
    magenta: '#7B1FA2',
    cyan: '#00838F',
    white: '#E5E7EB',
    brightBlack: '#6B7280',
    brightRed: '#E53935',
    brightGreen: '#43A047',
    brightYellow: '#F59E0B',
    brightBlue: '#1E88E5',
    brightMagenta: '#9C27B0',
    brightCyan: '#00ACC1',
    brightWhite: '#F9FAFB'
  },
  SOLARIZED_DARK: {
    id: 'SOLARIZED_DARK',
    label: 'Solarized Dark',
    background: '#002B36',
    foreground: '#839496',
    cursor: '#93A1A1',
    selectionBackground: 'rgba(131, 148, 150, 0.3)',
    black: '#073642',
    red: '#DC322F',
    green: '#859900',
    yellow: '#B58900',
    blue: '#268BD2',
    magenta: '#D33682',
    cyan: '#2AA198',
    white: '#EEE8D5',
    brightBlack: '#586E75',
    brightRed: '#CB4B16',
    brightGreen: '#586E75',
    brightYellow: '#657B83',
    brightBlue: '#839496',
    brightMagenta: '#6C71C4',
    brightCyan: '#93A1A1',
    brightWhite: '#FDF6E3'
  },
  DRACULA: {
    id: 'DRACULA',
    label: 'Dracula',
    background: '#282A36',
    foreground: '#F8F8F2',
    cursor: '#F8F8F2',
    selectionBackground: 'rgba(68, 71, 90, 0.75)',
    black: '#21222C',
    red: '#FF5555',
    green: '#50FA7B',
    yellow: '#F1FA8C',
    blue: '#BD93F9',
    magenta: '#FF79C6',
    cyan: '#8BE9FD',
    white: '#F8F8F2',
    brightBlack: '#6272A4',
    brightRed: '#FF6E6E',
    brightGreen: '#69FF94',
    brightYellow: '#FFFFA5',
    brightBlue: '#D6ACFF',
    brightMagenta: '#FF92DF',
    brightCyan: '#A4FFFF',
    brightWhite: '#FFFFFF'
  },
  MONOKAI: {
    id: 'MONOKAI',
    label: 'Monokai',
    background: '#272822',
    foreground: '#F8F8F2',
    cursor: '#F8F8F0',
    selectionBackground: 'rgba(73, 72, 62, 0.8)',
    black: '#272822',
    red: '#F92672',
    green: '#A6E22E',
    yellow: '#F4BF75',
    blue: '#66D9EF',
    magenta: '#AE81FF',
    cyan: '#A1EFE4',
    white: '#F8F8F2',
    brightBlack: '#75715E',
    brightRed: '#F92672',
    brightGreen: '#A6E22E',
    brightYellow: '#F4BF75',
    brightBlue: '#66D9EF',
    brightMagenta: '#AE81FF',
    brightCyan: '#A1EFE4',
    brightWhite: '#F9F8F5'
  }
}

export const TERMINAL_FONT_FAMILIES: Record<TerminalFontId, { label: string; css: string }> = {
  SYSTEM: {
    label: 'System Monospace',
    css: 'Consolas, "Courier New", monospace'
  },
  JETBRAINS_MONO: {
    label: 'JetBrains Mono',
    css: '"JetBrains Mono", "Cascadia Mono", Consolas, monospace'
  },
  FIRA_CODE: {
    label: 'Fira Code',
    css: '"Fira Code", "Cascadia Code", Consolas, monospace'
  },
  CASCADIA_MONO: {
    label: 'Cascadia Mono',
    css: '"Cascadia Mono", "Cascadia Code", Consolas, monospace'
  }
}

export const PROFILE_COLOR_TAGS: string[] = [
  '#4CAF50',
  '#2196F3',
  '#FF9800',
  '#E91E63',
  '#9C27B0',
  '#00BCD4',
  '#F44336',
  '#607D8B'
]

export const SESSION_MANAGER_COMMANDS: Record<string, (name: string) => string> = {
  TMUX: (name) =>
    `tmux new-session -A -s ${name} \\; set -gq allow-passthrough on \\; set -gq mouse on`,
  ZELLIJ: (name) => `zellij attach ${name} --create`,
  SCREEN: (name) => `screen -dRR ${name}`,
  BYOBU: (name) => `byobu new-session -A -s ${name} \\; set -gq mouse on`
}
