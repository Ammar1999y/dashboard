/* eslint-disable react-hooks/refs */
import * as React from 'react';

import { composeEventHandlers } from '@radix-ui/primitive';
import { useComposedRefs } from '@radix-ui/react-compose-refs';
import * as PopoverPrimitive from '@radix-ui/react-popover';
import { Primitive } from '@radix-ui/react-primitive';
import * as RovingFocusGroupPrimitive from '@radix-ui/react-roving-focus';
import { useControllableState } from '@radix-ui/react-use-controllable-state';
import { Command as CommandPrimitive } from 'cmdk';

export type ComboboxContextProps = {
  inputValue: string;
  onInputValueChange: (
    inputValue: string,
    reason: 'inputChange' | 'itemSelect' | 'clearClick'
  ) => void;
  onInputBlur?: (e: React.FocusEvent<HTMLInputElement, Element>) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentTabStopId: string | null;
  onCurrentTabStopIdChange: (currentTabStopId: string | null) => void;
  inputRef: React.RefObject<HTMLInputElement | null>;
  tagGroupRef: React.RefObject<React.ElementRef<
    typeof RovingFocusGroupPrimitive.Root
  > | null>;
  disabled?: boolean;
  required?: boolean;
} & (
  | Required<Pick<ComboboxSingleProps, 'type' | 'value' | 'onValueChange'>>
  | Required<Pick<ComboboxMultipleProps, 'type' | 'value' | 'onValueChange'>>
);

const ComboboxContext = React.createContext<ComboboxContextProps>({
  type: 'single',
  value: '',
  onValueChange: () => {},
  inputValue: '',
  onInputValueChange: () => {},
  onInputBlur: () => {},
  open: false,
  onOpenChange: () => {},
  currentTabStopId: null,
  onCurrentTabStopIdChange: () => {},
  inputRef: { current: null },
  tagGroupRef: { current: null },
  disabled: false,
  required: false,
});

const useComboboxContext = () => React.useContext(ComboboxContext);

type ComboboxType = 'single' | 'multiple';

interface ComboboxBaseProps
  extends
    React.ComponentProps<typeof PopoverPrimitive.Root>,
    Omit<
      React.ComponentProps<typeof CommandPrimitive>,
      'value' | 'defaultValue' | 'onValueChange'
    > {
  type?: ComboboxType | undefined;
  inputValue?: string;
  defaultInputValue?: string;
  onInputValueChange?: (
    inputValue: string,
    reason: 'inputChange' | 'itemSelect' | 'clearClick'
  ) => void;
  onInputBlur?: (e: React.FocusEvent<HTMLInputElement, Element>) => void;
  disabled?: boolean;
  required?: boolean;
}

interface ComboboxSingleProps {
  type: 'single';
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
}

interface ComboboxMultipleProps {
  type: 'multiple';
  value?: string[];
  defaultValue?: string[];
  onValueChange?: (value: string[]) => void;
}

type ComboboxProps = ComboboxBaseProps &
  (ComboboxSingleProps | ComboboxMultipleProps);

const Combobox = React.forwardRef(
  <T extends ComboboxType = 'single'>(
    {
      type = 'single' as T,
      open: openProp,
      onOpenChange,
      defaultOpen = false,
      modal,
      children,
      value: valueProp,
      defaultValue,
      onValueChange,
      inputValue: inputValueProp,
      defaultInputValue = '',
      onInputValueChange,
      onInputBlur,
      disabled,
      required,
      ...props
    }: ComboboxProps,
    ref: React.ForwardedRef<React.ElementRef<typeof CommandPrimitive>>
  ) => {
    type ComboboxValue<T extends ComboboxType = 'single'> = T extends 'single'
      ? string
      : T extends 'multiple'
        ? string[]
        : never;
    const [value, setValue] = useControllableState<ComboboxValue<T>>({
      prop: valueProp as ComboboxValue<T>,
      defaultProp: (defaultValue ??
        (type === 'multiple' ? [] : '')) as ComboboxValue<T>,
      onChange: onValueChange as (value: ComboboxValue<T>) => void,
    });
    const [inputValue, setInputValue] = useControllableState({
      prop: inputValueProp,
      defaultProp: defaultInputValue,
    });
    const [open, setOpen] = useControllableState({
      prop: openProp,
      defaultProp: defaultOpen,
      onChange: onOpenChange,
    });
    const [currentTabStopId, setCurrentTabStopId] = React.useState<
      string | null
    >(null);
    const inputRef = React.useRef<HTMLInputElement>(null);
    const tagGroupRef =
      React.useRef<React.ElementRef<typeof RovingFocusGroupPrimitive.Root>>(
        null
      );

    const handleInputValueChange: ComboboxContextProps['onInputValueChange'] =
      React.useCallback(
        (inputValue, reason) => {
          setInputValue(inputValue);
          onInputValueChange?.(inputValue, reason);
        },
        [setInputValue, onInputValueChange]
      );

    return (
      <ComboboxContext.Provider
        value={
          {
            type,
            value,
            onValueChange: setValue,
            inputValue,
            onInputValueChange: handleInputValueChange,
            onInputBlur,
            open,
            onOpenChange: setOpen,
            currentTabStopId,
            onCurrentTabStopIdChange: setCurrentTabStopId,
            inputRef,
            tagGroupRef,
            disabled,
            required,
          } as ComboboxContextProps
        }
      >
        <PopoverPrimitive.Root open={open} onOpenChange={setOpen} modal={modal}>
          <CommandPrimitive ref={ref} {...props}>
            {children}
            {!open && <CommandPrimitive.List aria-hidden hidden />}
          </CommandPrimitive>
        </PopoverPrimitive.Root>
      </ComboboxContext.Provider>
    );
  }
);
Combobox.displayName = 'Combobox';

export const ComboboxTagGroup = React.forwardRef<
  React.ElementRef<typeof RovingFocusGroupPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof RovingFocusGroupPrimitive.Root>
>((props, ref) => {
  const { currentTabStopId, onCurrentTabStopIdChange, tagGroupRef, type } =
    useComboboxContext();

  if (type !== 'multiple') {
    throw new Error(
      '<ComboboxTagGroup> should only be used when type is "multiple"'
    );
  }

  const composedRefs = useComposedRefs(ref, tagGroupRef);

  return (
    <RovingFocusGroupPrimitive.Root
      ref={composedRefs}
      tabIndex={-1}
      currentTabStopId={currentTabStopId}
      onCurrentTabStopIdChange={onCurrentTabStopIdChange}
      onBlur={() => onCurrentTabStopIdChange(null)}
      {...props}
    />
  );
});
ComboboxTagGroup.displayName = 'ComboboxTagGroup';

export interface ComboboxTagGroupItemProps extends Omit<
  React.ComponentPropsWithoutRef<typeof RovingFocusGroupPrimitive.Item>,
  'children'
> {
  children?: React.ReactNode;
  value: string;
  disabled?: boolean;
}

const ComboboxTagGroupItemContext = React.createContext<
  Pick<ComboboxTagGroupItemProps, 'value' | 'disabled'>
>({
  value: '',
  disabled: false,
});

const useComboboxTagGroupItemContext = () =>
  React.useContext(ComboboxTagGroupItemContext);

export const ComboboxTagGroupItem = React.forwardRef<
  React.ElementRef<typeof RovingFocusGroupPrimitive.Item>,
  ComboboxTagGroupItemProps
>(({ onClick, onKeyDown, value: valueProp, disabled, ...props }, ref) => {
  const { value, onValueChange, inputRef, currentTabStopId, type } =
    useComboboxContext();

  if (type !== 'multiple') {
    throw new Error(
      '<ComboboxTagGroupItem> should only be used when type is "multiple"'
    );
  }

  const lastItemValue = value.at(-1);

  return (
    <ComboboxTagGroupItemContext.Provider
      value={{ value: valueProp, disabled }}
    >
      <RovingFocusGroupPrimitive.Item
        ref={ref}
        onKeyDown={composeEventHandlers(onKeyDown, (event) => {
          if (event.key === 'Escape') {
            inputRef.current?.focus();
          } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            event.preventDefault();
            inputRef.current?.focus();
          } else if (
            currentTabStopId === lastItemValue &&
            event.key === 'ArrowRight'
          ) {
            inputRef.current?.focus();
          } else if (event.key === 'Backspace' || event.key === 'Delete') {
            onValueChange(value.filter((v) => v !== currentTabStopId));
            inputRef.current?.focus();
          }
        })}
        onClick={composeEventHandlers(
          onClick,
          () => disabled && inputRef.current?.focus()
        )}
        tabStopId={valueProp}
        focusable={!disabled}
        data-disabled={disabled}
        active={valueProp === lastItemValue}
        {...props}
      />
    </ComboboxTagGroupItemContext.Provider>
  );
});
ComboboxTagGroupItem.displayName = 'ComboboxTagGroupItem';

export const ComboboxTagGroupItemRemove = React.forwardRef<
  React.ElementRef<typeof Primitive.button>,
  React.ComponentPropsWithoutRef<typeof Primitive.button>
>(({ onClick, ...props }, ref) => {
  const { value, onValueChange, type } = useComboboxContext();

  if (type !== 'multiple') {
    throw new Error(
      '<ComboboxTagGroupItemRemove> should only be used when type is "multiple"'
    );
  }

  const { value: valueProp, disabled } = useComboboxTagGroupItemContext();

  return (
    <Primitive.button
      ref={ref}
      aria-hidden
      tabIndex={-1}
      disabled={disabled}
      onClick={composeEventHandlers(onClick, () =>
        onValueChange(value.filter((v) => v !== valueProp))
      )}
      {...props}
    />
  );
});
ComboboxTagGroupItemRemove.displayName = 'ComboboxTagGroupItemRemove';

/**
 * ⚠️ The input keeps cmdk's own `id`: never give it (or an `asChild` child) an
 * `id` of its own, which wins over cmdk's. Whenever the highlighted option
 * changes, cmdk refocuses its input by that id, and finding none it focuses
 * the list instead, so typing loses the input. Name it with the root's
 * `label`, not a `<label htmlFor>`.
 */
const ComboboxInput = React.forwardRef<
  React.ElementRef<typeof CommandPrimitive.Input>,
  Omit<
    React.ComponentProps<typeof CommandPrimitive.Input>,
    'value' | 'onValueChange'
  >
>(({ onKeyDown, onMouseDown, onFocus, onBlur, ...props }, ref) => {
  const {
    type,
    inputValue,
    onInputValueChange,
    onInputBlur,
    open,
    onOpenChange,
    value,
    onValueChange,
    inputRef,
    disabled,
    required,
    tagGroupRef,
  } = useComboboxContext();

  const composedRefs = useComposedRefs(ref, inputRef);
  const event = React.useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (!open && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        event.preventDefault();
        onOpenChange(true);
      }
      if (type !== 'multiple') {
        return;
      }
      if (!inputValue && event.key === 'ArrowLeft' && value.length > 0) {
        tagGroupRef.current?.focus();
      }
      if (!inputValue && event.key === 'Backspace') {
        onValueChange(value.slice(0, -1));
      }
    },
    [open, onOpenChange, type, inputValue, value, tagGroupRef, onValueChange]
  );
  return (
    <CommandPrimitive.Input
      ref={composedRefs}
      disabled={disabled}
      required={required}
      value={inputValue}
      onValueChange={(search) => {
        if (!open) {
          onOpenChange(true);
        }
        // In the same event, or React puts the controlled input back to its
        // old text until the state catches up: the caret jumps to the end and
        // an IME composition breaks.
        onInputValueChange(search, 'inputChange');
        if (!search && type === 'single') {
          onValueChange('');
        }
      }}
      onKeyDown={composeEventHandlers(onKeyDown, event)}
      onMouseDown={composeEventHandlers(onMouseDown, () =>
        onOpenChange(!!inputValue || !open)
      )}
      onFocus={composeEventHandlers(onFocus, () => onOpenChange(true))}
      onBlur={composeEventHandlers(onBlur, (event) => {
        if (!event.relatedTarget?.hasAttribute('cmdk-list')) {
          onInputBlur?.(event);
        }
      })}
      {...props}
    />
  );
});
ComboboxInput.displayName = 'ComboboxInput';

const ComboboxClear = React.forwardRef<
  React.ElementRef<typeof Primitive.button>,
  React.ComponentPropsWithoutRef<typeof Primitive.button>
>(({ onClick, ...props }, ref) => {
  const { value, onValueChange, inputValue, onInputValueChange, type } =
    useComboboxContext();

  const isValueEmpty = type === 'single' ? !value : value.length === 0;

  return (
    <Primitive.button
      ref={ref}
      disabled={isValueEmpty && !inputValue}
      onClick={composeEventHandlers(onClick, () => {
        if (type === 'single') {
          onValueChange('');
        } else {
          onValueChange([]);
        }
        onInputValueChange('', 'clearClick');
      })}
      {...props}
    />
  );
});
ComboboxClear.displayName = 'ComboboxClear';

const ComboboxTrigger = PopoverPrimitive.Trigger;

const ComboboxAnchor = PopoverPrimitive.Anchor;

const ComboboxPortal = PopoverPrimitive.Portal;

const ComboboxContent = React.forwardRef<
  React.ElementRef<typeof PopoverPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>
>(
  (
    {
      children,
      onOpenAutoFocus,
      onCloseAutoFocus,
      onInteractOutside,
      ...props
    },
    ref
  ) => {
    const { inputRef } = useComboboxContext();

    return (
      <PopoverPrimitive.Content
        asChild
        ref={ref}
        onOpenAutoFocus={composeEventHandlers(onOpenAutoFocus, (event) =>
          event.preventDefault()
        )}
        onCloseAutoFocus={composeEventHandlers(onCloseAutoFocus, (event) =>
          event.preventDefault()
        )}
        onInteractOutside={composeEventHandlers(onInteractOutside, (event) => {
          // Only this combobox's own input keeps it open; another combobox's
          // input is outside like anything else.
          if (event.target === inputRef.current) event.preventDefault();
        })}
        {...props}
      >
        <CommandPrimitive.List>{children}</CommandPrimitive.List>
      </PopoverPrimitive.Content>
    );
  }
);
ComboboxContent.displayName = 'ComboboxContent';

const ComboboxEmpty = CommandPrimitive.Empty;

const ComboboxLoading = CommandPrimitive.Loading;

interface ComboboxItemProps extends Omit<
  React.ComponentPropsWithoutRef<typeof CommandPrimitive.Item>,
  'value'
> {
  value: string;
}

const ComboboxItemContext = React.createContext({ isSelected: false });

const useComboboxItemContext = () => React.useContext(ComboboxItemContext);

const findComboboxItemText = (children: React.ReactNode) => {
  let text = '';

  React.Children.forEach(children, (child) => {
    if (text) {
      return;
    }

    if (React.isValidElement<{ children: React.ReactNode }>(child)) {
      text =
        child.type === ComboboxItemText
          ? (child.props.children as string)
          : findComboboxItemText(child.props.children);
    }
  });

  return text;
};

const ComboboxItem = React.forwardRef<
  React.ElementRef<typeof CommandPrimitive.Item>,
  ComboboxItemProps
>(({ value: valueProp, children, onMouseDown, ...props }, ref) => {
  const { type, value, onValueChange, onInputValueChange, onOpenChange } =
    useComboboxContext();

  const inputValue = React.useMemo(
    () => findComboboxItemText(children),
    [children]
  );

  const isSelected =
    type === 'single' ? value === valueProp : value.includes(valueProp);

  return (
    <ComboboxItemContext.Provider value={{ isSelected }}>
      <CommandPrimitive.Item
        ref={ref}
        onMouseDown={composeEventHandlers(onMouseDown, (event) =>
          event.preventDefault()
        )}
        onSelect={() => {
          if (type === 'multiple') {
            onValueChange(
              value.includes(valueProp)
                ? value.filter((v) => v !== valueProp)
                : [...value, valueProp]
            );
            onInputValueChange('', 'itemSelect');
          } else {
            onValueChange(valueProp);
            onInputValueChange(inputValue, 'itemSelect');
            // Schedule open change to the next tick.
            setTimeout(() => onOpenChange(false), 0);
          }
        }}
        value={inputValue}
        {...props}
      >
        {children}
      </CommandPrimitive.Item>
    </ComboboxItemContext.Provider>
  );
});
ComboboxItem.displayName = 'ComboboxItem';

const ComboboxItemIndicator = React.forwardRef<
  React.ElementRef<typeof Primitive.span>,
  React.ComponentPropsWithoutRef<typeof Primitive.span>
>((props, ref) => {
  const { isSelected } = useComboboxItemContext();

  if (!isSelected) {
    return null;
  }

  return <Primitive.span ref={ref} aria-hidden {...props} />;
});
ComboboxItemIndicator.displayName = 'ComboboxItemIndicator';

interface ComboboxItemTextProps extends React.ComponentPropsWithoutRef<
  typeof React.Fragment
> {
  children: string;
}

const ComboboxItemText = (props: ComboboxItemTextProps) => (
  <React.Fragment {...props} />
);
ComboboxItemText.displayName = 'ComboboxItemText';

const ComboboxGroup = CommandPrimitive.Group;

const ComboboxSeparator = CommandPrimitive.Separator;

const Root = Combobox;
export const TagGroup = ComboboxTagGroup;
export const TagGroupItem = ComboboxTagGroupItem;
export const TagGroupItemRemove = ComboboxTagGroupItemRemove;
const Input = ComboboxInput;
export const Clear = ComboboxClear;
const Trigger = ComboboxTrigger;
const Anchor = ComboboxAnchor;
const Portal = ComboboxPortal;
const Content = ComboboxContent;
const Empty = ComboboxEmpty;
const Loading = ComboboxLoading;
const Item = ComboboxItem;
const ItemIndicator = ComboboxItemIndicator;
const ItemText = ComboboxItemText;
const Group = ComboboxGroup;
const Separator = ComboboxSeparator;

export {
  Root,
  Input,
  Trigger,
  Anchor,
  Portal,
  Content,
  Empty,
  Loading,
  Item,
  ItemIndicator,
  ItemText,
  Group,
  Separator,
};
