import React from 'react';
import { ICONS } from '../lib/icons.js';

export default function Icon({ name, className, ...rest }) {
  return (
    <span
      className={className}
      {...rest}
      dangerouslySetInnerHTML={{ __html: ICONS[name] || '' }}
    />
  );
}
