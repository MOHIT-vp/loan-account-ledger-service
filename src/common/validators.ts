import { registerDecorator, ValidationOptions } from 'class-validator';
import { isIsoDate } from './dates';
import { isPositivePaise } from './money';

/** Positive integer paise given as a digit string or a safe JSON integer (max 10^15). */
export function IsPositivePaise(options?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isPositivePaise',
      target: object.constructor,
      propertyName,
      options: { message: `${propertyName} must be a positive integer amount of paise (string or integer, max 10^15)`, ...options },
      validator: { validate: (v: unknown) => isPositivePaise(v) },
    });
  };
}

export function IsIsoCalendarDate(options?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isIsoCalendarDate',
      target: object.constructor,
      propertyName,
      options: { message: `${propertyName} must be a calendar date in YYYY-MM-DD format`, ...options },
      validator: { validate: (v: unknown) => isIsoDate(v) },
    });
  };
}
