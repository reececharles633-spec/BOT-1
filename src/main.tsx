import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './index.css';

// The workstation is a single-purpose terminal; surface crashes instead of
// leaving a blank canvas, and keep one bad render from killing the session.
class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[workstation] render error', error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex h-screen items-center justify-center bg-terminal-950 p-6">
          <div className="max-w-md rounded-lg border border-bear/30 bg-terminal-900 p-5 text-center">
            <h1 className="text-sm font-semibold text-bear">Interface error</h1>
            <p className="mt-2 text-xs text-slate-400">{this.state.error.message}</p>
            <button
              onClick={() => window.location.reload()}
              className="mt-4 rounded border border-terminal-600 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-terminal-800"
            >
              Reload terminal
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
