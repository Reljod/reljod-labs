import "./job-butler.css";

/** The first paint while the Owner's desk is read: the bar, the figures and the map's frame. */
export function JobButlerSkeleton() {
  return (
    <div className="jb" data-theme="light" aria-busy="true">
      <div className="wrap">
        <div className="top">
          <div className="skel" style={{ width: 160, height: 28 }} />
        </div>
        <div className="summary">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="skel" style={{ width: 120, height: 64 }} />
          ))}
        </div>
        <div className="mapbox skel" />
      </div>
    </div>
  );
}
