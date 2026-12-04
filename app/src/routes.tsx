// The browser router over the route table (kept apart so tests can read the table without a DOM).
import { createBrowserRouter } from 'react-router';
import { routes } from './routeTable';

export { routes };
export const router = createBrowserRouter(routes);
