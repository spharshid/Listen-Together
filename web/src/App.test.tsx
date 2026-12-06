import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { App } from './App';

describe('App', () => {
  it('renders the name and a pending server status', () => {
    const html = renderToStaticMarkup(<App />);
    expect(html).toContain('Listen Together');
    expect(html).toContain('Checking the server');
  });

  it('renders each server status line', () => {
    expect(renderToStaticMarkup(<App initialStatus="reachable" />)).toContain('Server reachable');
    expect(renderToStaticMarkup(<App initialStatus="unreachable" />)).toContain(
      'Server not running yet',
    );
  });
});
