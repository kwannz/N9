import type { SVGProps } from "react";

export function N9Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M8 14H20V21H28V28H72V21H80V14H92V36H95V76H82V85H18V76H5V36H8ZM21 45V67H79V45Z"
        fillRule="evenodd"
        fill="currentColor"
      />
      <path className="n9-eyes" d="M31 50H41V62H31ZM59 50H69V62H59Z" fill="currentColor" />
    </svg>
  );
}
