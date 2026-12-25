import { operationsHealthBinding } from './operations';
import { storageHealthBinding } from './storage';

export const HEALTH_BINDINGS = [storageHealthBinding, operationsHealthBinding];
