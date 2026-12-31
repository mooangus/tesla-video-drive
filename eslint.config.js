'use strict';

const js = require('@eslint/js');
const html = require('eslint-plugin-html');

module.exports = [
  {
    ignores: ['node_modules/**'],
  },
  // Node.js sources: server and tests (CommonJS).
  {
    files: ['server/**/*.js', 'scripts/**/*.js', 'test/**/*.js', 'eslint.config.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: {
        require: 'readonly',
        module: 'readonly',
        exports: 'writable',
        process: 'readonly',
        console: 'readonly',
        Buffer: 'readonly',
        __dirname: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        fetch: 'readonly',
        URL: 'readonly',
        URLSearchParams: 'readonly',
        TextEncoder: 'readonly',
        TextDecoder: 'readonly',
        AbortSignal: 'readonly',
        AbortController: 'readonly',
        Response: 'readonly',
        Request: 'readonly',
        Headers: 'readonly',
      },
    },
    rules: {
      ...js.configs.recommended.rules,
      // Best-effort cleanup paths intentionally swallow errors
      // (try { x.close(); } catch (e) {}); that is the empty-catch idiom.
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
    },
  },
  // Browser sources: shared player modules and the inline scripts in pages.
  {
    files: ['public/**/*.js', 'public/**/*.html'],
    plugins: { html: html },
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: {
        window: 'readonly',
        document: 'readonly',
        location: 'readonly',
        navigator: 'readonly',
        history: 'readonly',
        localStorage: 'readonly',
        sessionStorage: 'readonly',
        console: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        requestAnimationFrame: 'readonly',
        URL: 'readonly',
        URLSearchParams: 'readonly',
        WebSocket: 'readonly',
        Worker: 'readonly',
        fetch: 'readonly',
        TextDecoder: 'readonly',
        AudioContext: 'readonly',
        webkitAudioContext: 'readonly',
        AudioBufferSourceNode: 'readonly',
        VideoDecoder: 'readonly',
        AudioDecoder: 'readonly',
        EncodedVideoChunk: 'readonly',
        EncodedAudioChunk: 'readonly',
        WebGLRenderingContext: 'readonly',
        HTMLCanvasElement: 'readonly',
        Image: 'readonly',
        CanvasRenderingContext2D: 'readonly',
        performance: 'readonly',
        Promise: 'readonly',
        Event: 'readonly',
        MouseEvent: 'readonly',
        KeyboardEvent: 'readonly',
        TVDMedia: 'readonly',
        TVDCore: 'readonly',
        TVDUserSettings: 'readonly',
        TVDRemote: 'readonly',
        TVDMobileAuth: 'readonly',
        Blob: 'readonly',
        screen: 'readonly',
        HTMLVideoElement: 'readonly',
        HTMLElement: 'readonly',
        FileReader: 'readonly',
        alert: 'readonly',
      },
    },
    rules: {
      ...js.configs.recommended.rules,
      // Best-effort cleanup paths intentionally swallow errors.
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
      // The pages intentionally assign globals (TVDMedia, handlers) and use
      // inline event-driven flow.
      'no-implicit-globals': 'off',
    },
  },
];
