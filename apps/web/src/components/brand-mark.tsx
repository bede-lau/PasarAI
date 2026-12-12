import Image from "next/image";

type BrandMarkProps = {
  className?: string;
};

export function BrandMark({ className = "brand-mark" }: BrandMarkProps) {
  return (
    <Image className={className} src="/pasarai.png" width={38} height={38} alt="" />
  );
}
