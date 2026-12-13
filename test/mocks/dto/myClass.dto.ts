import { Type } from 'class-transformer';
import { IsInt, IsString, MaxLength, ValidateNested } from 'class-validator';

export class MyClass {
  @IsString()
  @MaxLength(5, { message: 'The name must be less than 5' })
  name: string;

  @IsInt()
  age: number;
}

export class MyNestedClass {
  @ValidateNested()
  @Type(() => MyClass)
  inner: MyClass;
}

export class MyUntypedNestedClass {
  @ValidateNested()
  inner: MyClass;
}
