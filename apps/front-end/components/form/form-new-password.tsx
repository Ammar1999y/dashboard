import type { ComponentProps } from 'react';

import { memo, useMemo } from 'react';

import { AnimatePresence, motion } from 'framer-motion';
import { useWatch } from 'react-hook-form';
import {
  checkPasswordRules,
  PASSWORD_RULES,
} from '@app/shared/validation/rules';
import {
  MSG_PASSWORD_MUST_CONTAIN,
  MSG_PASSWORD_REQUIREMENTS,
  MSG_PASSWORD_RULE_MET,
  MSG_PASSWORD_RULE_UNMET,
  MSG_PASSWORD_RULES_LABEL,
} from '@/constants/messages';
import { fieldMessage } from '@/lib/motion';
import { cn } from '@/lib/utils';

import { Icon } from '@/components/ui/icon';

import FormPassword from './form-password';

/** One entry per score, from no rule met to all of them. */
type ByScore = readonly string[] & {
  length: [unknown, ...typeof PASSWORD_RULES]['length'];
};

const STRENGTH_COLORS = [
  'bg-border',
  'bg-destructive',
  'bg-destructive',
  'bg-error',
  'bg-warning',
  'bg-warning-dark',
  'bg-success',
] as const satisfies ByScore;

const STRENGTH_TEXTS = [
  'أدخل كلمة مرور',
  'كلمة مرور ضعيفة',
  'كلمة مرور ضعيفة',
  'كلمة مرور متوسطة',
  'كلمة مرور قوية!',
  'كلمة مرور قوية جداً!!',
  'كلمة مرور قوية جداً!!',
] as const satisfies ByScore;

// The field's wrapper is the group: focus on its input or on the input's
// show-password button keeps the rules open.
const FIELD_GROUP = 'group/new-password';
const DETAILS_CLASS =
  'invisible grid grid-rows-[0fr] opacity-0 transition-[grid-template-rows,opacity,visibility] duration-300 group-focus-within/new-password:visible group-focus-within/new-password:grid-rows-[1fr] group-focus-within/new-password:opacity-100';

/**
 * The meter under a new password: the bar while there is a password, the
 * words and the rules only while focus is in the field.
 */
const PasswordStrength = memo(({ name }: { name: string }) => {
  const watched: unknown = useWatch({ name });
  const password = typeof watched === 'string' ? watched : '';

  const calculateStrength = useMemo(() => {
    const results = checkPasswordRules(password);
    const requirements = PASSWORD_RULES.map((rule) => ({
      rule,
      met: results[rule],
      text: MSG_PASSWORD_REQUIREMENTS[rule],
    }));

    return {
      score: requirements.filter((req) => req.met).length,
      requirements,
    };
  }, [password]);

  const meterStyle = useMemo(
    () => ({
      width: `${(calculateStrength.score / PASSWORD_RULES.length) * 100}%`,
    }),
    [calculateStrength.score]
  );

  return (
    <AnimatePresence>
      {!!password && (
        <motion.div
          variants={fieldMessage}
          initial='hidden'
          animate='show'
          exit='exit'
          className='w-full select-none'
        >
          <div className='h-3' />
          <div
            className='mb-2 h-1 overflow-hidden rounded-full bg-border'
            role='progressbar'
            aria-valuenow={calculateStrength.score}
            aria-valuemin={0}
            aria-valuemax={PASSWORD_RULES.length}
          >
            <div
              className={cn(
                'h-full transition-all duration-500',
                STRENGTH_COLORS[calculateStrength.score]
              )}
              style={meterStyle}
            />
          </div>

          <div className={DETAILS_CLASS}>
            <div className='min-h-0 overflow-hidden'>
              <p className='mb-2 flex justify-between text-sm'>
                <span className='font-medium'>{MSG_PASSWORD_MUST_CONTAIN}</span>
                <span>{STRENGTH_TEXTS[calculateStrength.score]}</span>
              </p>

              <ul className='space-y-1.5' aria-label={MSG_PASSWORD_RULES_LABEL}>
                {calculateStrength.requirements.map((req) => (
                  <li key={req.rule} className='flex items-center gap-2'>
                    {req.met ? (
                      <Icon
                        icon='solar:check-read-linear'
                        className='size-4 text-success-dark'
                      />
                    ) : (
                      <Icon
                        icon='solar:close-linear'
                        className='size-4 text-muted-foreground'
                      />
                    )}
                    <span
                      className={cn(
                        'text-xs',
                        req.met ? 'text-success-dark' : 'text-muted-foreground'
                      )}
                    >
                      {req.text}
                      <span className='sr-only'>
                        {req.met
                          ? MSG_PASSWORD_RULE_MET
                          : MSG_PASSWORD_RULE_UNMET}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
});

PasswordStrength.displayName = 'PasswordStrength';

type FormNewPasswordProps = Omit<
  ComponentProps<typeof FormPassword>,
  'autoComplete'
>;

/** A field for choosing a password, with its strength meter under it. */
const FormNewPassword = memo((props: FormNewPasswordProps) => (
  <div className={FIELD_GROUP}>
    <FormPassword {...props} autoComplete='new-password' />
    <PasswordStrength name={props.name} />
  </div>
));

FormNewPassword.displayName = 'FormNewPassword';

export default FormNewPassword;
