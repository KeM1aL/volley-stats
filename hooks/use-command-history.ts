import { useRef } from 'react';
import { CommandHistory } from '@/lib/commands/command';

export function useCommandHistory(): CommandHistory {
  const history = useRef(new CommandHistory());

  return history.current;
}
