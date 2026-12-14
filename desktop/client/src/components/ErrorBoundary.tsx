import { Component, type ReactNode } from 'react'
import { AlertTriangle } from 'lucide-react'
import i18n from '../i18n'
import { friendly } from '../lib/turn'

interface Props { children: ReactNode }
interface State { hasError: boolean; error: Error | null }

export default class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, error: null }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('ErrorBoundary caught:', error, info.componentStack)
  }

  render() {
    if (this.state.hasError) {
      // Friendly three-part copy (playbook P1-3): what happened, the plain-words
      // reason via `friendly` (never the raw message or a stack), what to do next.
      const title = String(i18n.t('errorBoundary.title', { defaultValue: 'Something went wrong in this part of the app' }))
      const next = String(i18n.t('errorBoundary.next', { defaultValue: 'What to do next: try again. If it keeps happening, restart the app and open Help — your conversations and documents are kept by the engine on this computer.' }))
      const retry = String(i18n.t('common.tryAgain', { defaultValue: 'Try again' }))
      // friendly() falls back to the raw first line for errors it does not
      // recognise; a crash boundary must never show that (it can carry a
      // stack fragment or a secret), so an unrecognised error gets the
      // generic sentence instead. Mirrors friendly()'s clipping exactly.
      const plain = friendly(this.state.error)
      const first = String(this.state.error?.message || '').split('\n')[0].replace(/^Error:\s*/, '')
      const clipped = first.length > 160 ? `${first.slice(0, 157)}…` : first
      const reason = !first || plain === clipped
        ? String(i18n.t('errorBoundary.generic', { defaultValue: 'An unexpected error occurred. This conversation is not changed by it.' }))
        : plain
      return (
        <div role="alert" data-testid="error-boundary" className="min-h-[300px] flex flex-col items-center justify-center p-8 text-center">
          <AlertTriangle size={32} className="text-red-400 mb-4" aria-hidden="true" />
          <h2 className="font-serif text-lg text-parchment mb-2">{title}</h2>
          <p className="text-parchment/90 text-sm mb-2 max-w-md">{reason}</p>
          <p className="text-cream-dark text-sm mb-4 max-w-md">{next}</p>
          <button
            onClick={() => this.setState({ hasError: false, error: null })}
            className="btn-primary text-sm"
          >
            {retry}
          </button>
        </div>
      )
    }
    return this.props.children
  }
}
