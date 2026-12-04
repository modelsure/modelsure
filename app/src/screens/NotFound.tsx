import { Link } from 'react-router';
import { toHome, toMatrix } from '../lib/href';
import { useTitle } from '../lib/useTitle';

export default function NotFound() {
  useTitle('Not found');
  return (
    <div className="page">
      <h1 className="page-title">No page at this address</h1>
      <p className="empty">The app has four places: <Link to={toHome()}>Home</Link>, Compare, Review and Traffic. <Link to={toMatrix()}>Open Compare models</Link>.</p>
    </div>
  );
}
