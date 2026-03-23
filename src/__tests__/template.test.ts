import { describe, it, expect } from 'vitest';
import { renderTemplate } from '../template.js';

describe('renderTemplate', () => {
  it('should replace a simple variable', () => {
    const result = renderTemplate('Hello {{ name }}', { name: 'World' });
    expect(result).toBe('Hello World');
  });

  it('should handle multiple variables', () => {
    const result = renderTemplate('{{ greeting }} {{ name }}!', {
      greeting: 'Hi',
      name: 'Alice',
    });
    expect(result).toBe('Hi Alice!');
  });

  it('should leave unresolved variables as-is', () => {
    const result = renderTemplate('{{ unknown }}', {});
    expect(result).toBe('{{ unknown }}');
  });

  it('should resolve chained/nested templates', () => {
    const result = renderTemplate('{{ base_url }}/users', {
      base_url: '{{ host }}/{{ version }}',
      host: 'https://api.example.com',
      version: 'v1',
    });
    expect(result).toBe('https://api.example.com/v1/users');
  });

  it('should handle dot-notation for nested objects', () => {
    const result = renderTemplate('{{ user.name }}', {
      user: { name: 'Bob' },
    });
    expect(result).toBe('Bob');
  });

  it('should guard against circular references', () => {
    const result = renderTemplate('{{ a }}', {
      a: '{{ b }}',
      b: '{{ a }}',
    });
    // Should not infinite loop — returns after MAX_DEPTH
    expect(typeof result).toBe('string');
  });
});
