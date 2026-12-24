// Under native ESM (jest --experimental-vm-modules), jest injects
// describe/it/expect/beforeEach as globals but NOT the `jest` mock-control
// object — per jest's ESM docs it must be imported from '@jest/globals'.
// Expose it once here via setupFilesAfterEnv instead of editing every spec.
// Type-only uses like `jest.Mock` / `jest.Mocked<T>` still resolve through
// ambient @types/jest.
import { jest } from '@jest/globals';

(globalThis as typeof globalThis & { jest: typeof jest }).jest = jest;
