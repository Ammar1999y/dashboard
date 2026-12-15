import type { FieldArrayItemProps } from '.';
import type { ReactNode } from 'react';

import { ACCEPT_IMAGES } from '@/lib/files/accept';

import { cardSurface } from '@/components/ui/card-surface';
import { FileUpload } from '@/components/shared/file-upload';

import FormSwitch from '../form-switch';
import FieldArrayItemActions from './item-actions';

interface ImageItemCardProps extends FieldArrayItemProps {
  /** The row's `isActive` path. */
  statusName: string;
  statusAriaLabel: string;
  /** The row's fields. */
  children: ReactNode;
}

/** A field-array row: its fields beside a status toggle and one image. */
const ImageItemCard = ({
  index,
  onRemove,
  showDragHandle,
  readOnly,
  statusName,
  statusAriaLabel,
  children,
}: ImageItemCardProps) => (
  <div className={cardSurface}>
    <div className='flex flex-col-reverse gap-x-4 gap-y-5 md2:flex-row'>
      <div className='flex-1'>{children}</div>
      <div className='flex flex-[.7] flex-col gap-2'>
        <FieldArrayItemActions
          index={index}
          onRemove={onRemove}
          showDragHandle={showDragHandle}
          readOnly={readOnly}
          className='pb-2'
        >
          <FormSwitch name={statusName} ariaLabel={statusAriaLabel} />
        </FieldArrayItemActions>
        <FileUpload
          maxFiles={1}
          accept={ACCEPT_IMAGES}
          className='flex max-h-52 flex-1'
          dropzoneTextClassName='text-sm'
          disabled={readOnly}
        />
      </div>
    </div>
  </div>
);

export default ImageItemCard;
