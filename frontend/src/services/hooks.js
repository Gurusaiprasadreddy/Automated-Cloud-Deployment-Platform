import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.js';

/** Loads a path, then refreshes it. `interval(data)` returns the next delay in ms, or null to stop. */
export function useResource(path, interval = () => null) {
  const [state, setState] = useState({ data: null, error: null });
  const latestInterval = useRef(interval);
  latestInterval.current = interval;
  const reloadRef = useRef(() => {});

  useEffect(() => {
    let timer;
    let run = 0;
    let closed = false;
    const load = async () => {
      clearTimeout(timer);
      const mine = ++run; // a newer request makes older answers irrelevant
      let delay = 5000;
      try {
        const data = await api.get(path);
        if (closed || mine !== run) return;
        setState({ data, error: null });
        delay = latestInterval.current(data);
      } catch (error) {
        if (closed || mine !== run) return;
        setState((s) => ({ ...s, error }));
        if (error.status >= 400 && error.status < 500) return;
      }
      if (delay != null) timer = setTimeout(load, delay);
    };
    reloadRef.current = load;
    setState({ data: null, error: null });
    load();
    return () => { closed = true; clearTimeout(timer); };
  }, [path]);

  return { ...state, reload: useCallback(() => reloadRef.current(), []) };
}

/** Wraps an async action with pending and error state. */
export function useAction(fn) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(null);
  const run = async (...args) => {
    setPending(true);
    setError(null);
    try {
      return await fn(...args);
    } catch (err) {
      setError(err);
    } finally {
      setPending(false);
    }
  };
  return { run, pending, error };
}

export function useTitle(title) {
  useEffect(() => { document.title = title ? `${title} · DeployHub` : 'DeployHub'; }, [title]);
}
